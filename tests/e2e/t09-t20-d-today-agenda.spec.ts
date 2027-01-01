import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { addCairoDays, getCairoTodayDateString } from '@/lib/cairo-date';
import { seedT04Owner, deleteT04Owner, signInWithTotp } from '../helpers/t04-auth';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { expectShellReady, expectNoPageOverflow } from '../helpers/t04-layout';

setupTestEncryptionKeys();
test.afterAll(async () => { await closeDbPool(); });

test('D @responsive @a11y: court days, exact times, calendar and hearing history round trip', async ({ page }) => {
  const db = getPrismaClient();
  const owner = await seedT04Owner({ label: 't20-d' });
  const matterIds: string[] = [];
  const courtIds: string[] = [];
  const audit = { createdById: owner.id, updatedById: owner.id };
  const id = randomUUID().slice(0, 6);
  try {
    const matter = await db.matter.create({ data: {
      ...audit, fileCode: 'LO-2026-' + id, title: 'ملف مواعيد تجريبي', kind: 'LITIGATION', status: 'ACTIVE',
    } });
    matterIds.push(matter.id);
    for (const i of [0, 1]) {
      const court = await db.court.create({ data: { ...audit, name: 'محكمة اختبار ' + i + id } });
      courtIds.push(court.id);
      const proc = await db.proceeding.create({ data: {
        ...audit, matterId: matter.id, courtId: court.id, instance: 'FIRST_INSTANCE',
        numberText: '004' + i, yearLabel: '2031', registerType: 'مدني', status: 'ACTIVE',
      } });
      await db.hearing.createMany({ data: Array.from({ length: 21 }, (_, j) => ({
        ...audit, proceedingId: proc.id, status: 'SCHEDULED' as const,
        hearingDate: new Date(Date.UTC(2031, 0, j + 1)),
        hearingTime: j === 0 || i === 0 ? '09:00' : j === 1 ? null : '11:00',
      })) });
    }
    await signInWithTotp(page, owner);
    const width = page.viewportSize()!.width;
    if (width !== 1440) await page.evaluate(() => localStorage.setItem('diwan_theme', 'dark'));
    const url = '/agenda?view=month&anchorDate=2031-01-01&types=HEARING';
    await page.goto(url);
    await expectShellReady(page);
    const summary = page.getByTestId('multi-court-days');
    const toggle = summary.locator('summary');
    await expect(toggle).toContainText('٢١');
    await expect(summary).not.toHaveAttribute('open', '');
    if (width === 1440) await expect(page.getByTestId('agenda-month-day-2031-01-01')).toBeInViewport();
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(summary.locator('a')).toHaveCount(42);
    await expect(summary.locator('strong')).toHaveCount(2);
    await expect(summary.locator('a').nth(3)).toBeVisible();
    await expectNoPageOverflow(page);
    await page.keyboard.press('Space');
    await expect(toggle).toBeFocused();
    await expect(summary.locator('a').first()).toBeHidden();
    expect(new URL(page.url()).searchParams.get('types')).toBe('HEARING');
    if (width === 390) {
      await page.setViewportSize({ width: 320, height: 800 });
      await toggle.click();
      await expectNoPageOverflow(page);
    }
    if (width === 768) {
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      await toggle.click();
      await expectNoPageOverflow(page);
    }
    await page.goto(url + '&courtId=' + courtIds[0]);
    await expect(page.getByTestId('agenda-month-day-2031-01-01')).toBeVisible();
    await expect(summary).toHaveCount(0);
    await page.goto('/matters/' + matter.id + '?tab=hearings');
    const panel = page.getByTestId('matter-hearings-panel');
    const link = panel.getByRole('link', { name: 'تفاصيل الجلسة' }).first();
    const href = await link.getAttribute('href');
    expect(href).toMatch(/^\/hearings\/[\da-f-]+\?from=history$/);
    await link.click();
    await expect(page).toHaveURL(new URL(href!, page.url()).href);
    await page.getByRole('link', { name: 'الرجوع إلى جلسات القضية' }).click();
    await expect(panel).toBeVisible();
    await expect(page).toHaveURL(new RegExp('/matters/' + matter.id + '\\?tab=hearings$'));

    if (width === 1440) {
      const date = getCairoTodayDateString();
      const today = new Date(date + 'T00:00:00Z');
      const proc = await db.proceeding.findFirstOrThrow({ where: { matterId: matter.id } });
      await db.hearing.createMany({ data: [today, new Date(addCairoDays(date, 1) + 'T00:00:00Z')].map(hearingDate => ({
        ...audit, proceedingId: proc.id, hearingDate, hearingTime: null, status: 'SCHEDULED' as const,
      })) });
      await page.goto('/');
      await expect(page.getByTestId('home-review-hearings')).toContainText('بدون ساعة محددة');
      await expect(page.getByText('لا توجد جلسات متبقية اليوم', { exact: false })).toHaveCount(0);
      await db.task.createMany({ data: Array.from({ length: 205 }, (_, i) => ({
        ...audit, matterId: matter.id, title: 'اختبار صفوف اليوم ' + i, dueDate: today,
      })) });
      await page.goto('/today');
      await expect(page.getByRole('link', { name: 'فتح الأجندة', exact: true }).first()).toHaveAttribute('href', '/agenda');
      await expect(page.locator('#today-tasks-heading')).toContainText('205');
      const overflow = page.getByTestId('preview-tasks');
      await expect(overflow).toContainText('٢٠٠ من ٢٠٥');
      await overflow.getByRole('link').click();
      await expect(page.getByRole('heading', { name: 'المهام المستحقة اليوم والمتأخرة' })).toBeVisible();
      await page.getByRole('navigation', { name: 'صفحات القائمة' }).getByText('التالي').click();
      await expect(page.getByText('صفحة ٢', { exact: true })).toBeVisible();
      expect(new URL(page.url()).searchParams.get('date')).toBe(date);
      await page.goto('/today?list=tasks&page=2&date=' + addCairoDays(date, -1));
      await expect(page.getByText(/تغيّر اليوم بتوقيت القاهرة/)).toBeVisible();
      await page.getByRole('link', { name: 'فتح القائمة الحالية من البداية' }).click();
      await expect(page.getByText('صفحة ١', { exact: true })).toBeVisible();
    }
  } finally {
    const { pool } = createValidatedTestPool();
    try {
      await cleanupMatterFixtures(db, matterIds);
      await cleanupReferenceFixtures(db, { courtIds });
      await deleteAuditEventsForTest(db, { userId: owner.id });
      await db.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
      await cleanupTrackedFixtures(pool, { userIds: [owner.id] });
      await deleteT04Owner(owner.id);
    } finally {
      await pool.end();
    }
  }
});
