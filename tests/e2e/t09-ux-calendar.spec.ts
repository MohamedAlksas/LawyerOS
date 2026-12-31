import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import {
  addCairoDays,
  getCairoMonthRange,
  getCairoTodayDateString,
} from '@/lib/cairo-date';
import {
  formatIsoToArabicDmy,
  toArabicIndicDigits,
} from '@/lib/arabic-date-input';
import { formatHearingDateDisplay } from '@/components/hearings/hearing-ui-types';
import { closeDbPool } from '@/lib/db';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { cleanupPartyFixtures, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import {
  deleteT04Owner,
  seedT04Owner,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import { deleteAuditEventsForTest, deleteHearingResultsForTest } from '../helpers/test-db';

const EVIDENCE_DIR = path.resolve(process.cwd(), 'test-results', 't20-ux-c-evidence');

function activeCalendarSurface(page: Page, isMobile: boolean): Locator {
  if (isMobile) {
    return page.locator('[role="dialog"][aria-modal="true"]').filter({
      has: page.getByRole('button', { name: 'إغلاق التقويم' }),
    });
  }
  return page.locator('.diwan-date-popover');
}

async function expectCalendarToFit(surface: Locator) {
  const calendar = surface.locator('.diwan-rdp');
  await expect(calendar.locator('th')).toHaveCount(7);
  const overflow = await calendar.evaluate((root) => {
    const bounds = root.getBoundingClientRect();
    const nodes = root.querySelectorAll<HTMLElement>(
      '.diwan-rdp-months, .diwan-rdp-caption-label, th, button[data-day-iso]'
    );
    return Array.from(nodes).filter((el) => {
      const box = el.getBoundingClientRect();
      return box.left < bounds.left - 1 || box.right > bounds.right + 1 ||
        el.scrollWidth > el.clientWidth + 1;
    }).map((el) => el.className);
  });
  expect(overflow).toEqual([]);
}

function monthDayButton(surface: Locator, iso: string): Locator {
  return surface.locator(`button[data-day-iso="${iso}"]`);
}

function getIsoDayNumber(iso: string): string {
  return iso.slice(8, 10);
}

function pickTwoSafeDaysInSameMonth(anchorIso: string): { first: string; second: string; sameDay: string } {
  const { startDate } = getCairoMonthRange(anchorIso);
  const first = addCairoDays(startDate, 9);
  const second = addCairoDays(startDate, 14);
  return { first, second, sameDay: addCairoDays(startDate, 11) };
}

test.describe('T20 UX-C Shared Arabic Date Picker & Range Picker E2E', () => {
  const runId = randomUUID().slice(0, 6);

  let owner: T04Owner;
  let courtId: string;
  let partyId: string;
  let matterId: string;
  let clientMatterPartyId: string;
  let proceedingId: string;
  let resultHearingId: string;
  let draftAgreementId: string;

  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdCourtIds: string[] = [];
  const createdHearingIds: string[] = [];
  const createdDeadlineIds: string[] = [];
  const createdTaskIds: string[] = [];

  test.beforeAll(async () => {
    setupTestEncryptionKeys();
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

    const prisma = getPrismaClient();
    owner = await seedT04Owner({ label: `uxc-${runId}`, name: `الأستاذ تقويم ${runId}` });

    const court = await prisma.court.create({
      data: {
        name: `محكمة تقويم اختبار ${runId}`,
        code: `UXC-${runId.toUpperCase()}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtId = court.id;
    createdCourtIds.push(courtId);

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل تقويم اختبار ${runId}`,
        nameNormalized: `موكل تقويم اختبار ${runId}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    partyId = party.id;
    createdPartyIds.push(partyId);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `UXC-${runId}`,
        title: `دعوى اختبار التقويم المشترك ${runId}`,
        titleNormalized: `دعوى اختبار التقويم المشترك ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterId = matter.id;
    createdMatterIds.push(matterId);

    const mp = await prisma.matterParty.create({
      data: {
        matterId,
        partyId,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    clientMatterPartyId = mp.id;

    const proc = await prisma.proceeding.create({
      data: {
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        registerType: 'مدني كلي',
        circuit: 'الدائرة الثانية',
        numberText: '5101',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    proceedingId = proc.id;

    const resultHearing = await prisma.hearing.create({
      data: {
        proceedingId,
        hearingDate: new Date('2026-12-20T00:00:00.000Z'),
        hearingTime: null,
        status: 'SCHEDULED',
        purpose: `جلسة نتيجة تقويم ${runId}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    resultHearingId = resultHearing.id;
    createdHearingIds.push(resultHearingId);

    const draftAgreement = await prisma.feeAgreement.create({
      data: {
        matterId,
        clientMatterPartyId,
        description: `اتفاق أتعاب مسودة تقويم ${runId}`,
        totalAmountPiastres: BigInt(100000),
        currency: 'EGP',
        agreementDate: new Date('2026-12-15T00:00:00.000Z'),
        chargingMethod: 'FIXED',
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    draftAgreementId = draftAgreement.id;
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    const matterDeadlines = await prisma.deadline.findMany({
      where: { matterId: { in: createdMatterIds } },
      select: { id: true },
    });
    const allDeadlineIds = [...new Set([...createdDeadlineIds, ...matterDeadlines.map((d) => d.id)])];
    const matterTasks = await prisma.task.findMany({
      where: { matterId: { in: createdMatterIds } },
      select: { id: true },
    });
    const allTaskIds = [...new Set([...createdTaskIds, ...matterTasks.map((t) => t.id)])];
    const matterHearings = await prisma.hearing.findMany({
      where: { proceeding: { matterId: { in: createdMatterIds } } },
      select: { id: true },
    });
    const allHearingIds = [...new Set([...createdHearingIds, ...matterHearings.map((h) => h.id)])];

    if (allDeadlineIds.length > 0) {
      await prisma.jobRun.deleteMany({
        where: { sourceType: 'Deadline', sourceId: { in: allDeadlineIds } },
      }).catch(() => {});
    }
    if (allTaskIds.length > 0) {
      await prisma.jobRun.deleteMany({
        where: { sourceType: 'Task', sourceId: { in: allTaskIds } },
      }).catch(() => {});
    }
    if (allHearingIds.length > 0) {
      await prisma.jobRun.deleteMany({
        where: { sourceType: 'Hearing', sourceId: { in: allHearingIds } },
      }).catch(() => {});
    }

    if (owner?.id) {
      await deleteHearingResultsForTest(prisma, { createdById: owner.id }).catch(() => {});
      await deleteAuditEventsForTest(prisma, { userId: owner.id }).catch(() => {});
      await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } }).catch(() => {});
    }
    if (allTaskIds.length > 0) {
      await prisma.task.deleteMany({ where: { id: { in: allTaskIds } } }).catch(() => {});
    }
    if (allDeadlineIds.length > 0) {
      await prisma.deadline.deleteMany({ where: { id: { in: allDeadlineIds } } }).catch(() => {});
    }
    await prisma.feeAgreement.deleteMany({ where: { matterId: { in: createdMatterIds } } }).catch(() => {});
    await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
    await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
    await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds }).catch(() => {});
    if (owner?.id) {
      await deleteT04Owner(owner.id).catch(() => {});
    }
    await closeDbPool();
  });

  test('manual typing, digits, ISO paste, invalid & bound rejection, FormData payload and reset @a11y', async ({ page }, testInfo) => {
    const isDesktop = (page.viewportSize()?.width ?? 1440) >= 1024;
    await signInWithTotp(page, owner);

    // Part A: Native <form noValidate> (ScheduleHearingModal)
    await page.goto(`/matters/${matterId}/proceedings/${proceedingId}`);
    await page.getByTestId('schedule-hearing-button').click();

    const dateInput = page.getByTestId('schedule-hearing-date-input');
    await expect(dateInput).toBeVisible();
    await expect(dateInput).toHaveAttribute('type', 'text');
    await expect(dateInput).toHaveAttribute('placeholder', '٢٥/١٢/٢٠٢٦');
    await expect(dateInput).not.toHaveAttribute('name', /.+/);

    const initialFormData = await dateInput.evaluate((el) => {
      const form = (el as HTMLInputElement).form;
      if (!form) return null;
      return new FormData(form).getAll('hearingDate');
    });
    expect(initialFormData).not.toBeNull();
    expect(initialFormData).toHaveLength(1);
    expect(initialFormData?.[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    await dateInput.clear();
    await dateInput.pressSequentially('2512202');
    await expect(dateInput).not.toHaveAttribute('aria-invalid', 'true');
    await expect(dateInput).toHaveAttribute('data-iso-value', '');
    await dateInput.pressSequentially('6');
    await expect(dateInput).toHaveValue('٢٥/١٢/٢٠٢٦');
    await expect(dateInput).toHaveAttribute('data-iso-value', '2026-12-25');
    await dateInput.fill('٣١٠٢٢٠٢٦');
    await expect(dateInput).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('input[type="hidden"][name="hearingDate"]')).toHaveValue('');
    await dateInput.fill('٢٥/١٢/٢٠٢٦');
    await expect(dateInput).toHaveAttribute('data-iso-value', '2026-12-25');
    await expect(page.locator('input[type="hidden"][name="hearingDate"]')).toHaveValue('2026-12-25');

    await dateInput.fill('28/12/2026');
    await expect(dateInput).toHaveAttribute('data-iso-value', '2026-12-28');

    await dateInput.fill('2027-01-15');
    await dateInput.blur();
    await expect(dateInput).toHaveAttribute('data-iso-value', '2027-01-15');
    await expect(dateInput).toHaveValue(formatIsoToArabicDmy('2027-01-15'));

    // Backspace / partial edit: while focused on an incomplete prefix, no assertive alert/aria-invalid fires;
    // on blur or submit, inline alert + aria-invalid appear and block <form noValidate> submit.
    await dateInput.click();
    await dateInput.fill('25/12');
    await expect(dateInput).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('[role="alert"]').filter({ hasText: 'صيغة التاريخ' })).toHaveCount(0);
    await expect(dateInput).toHaveAttribute('data-iso-value', '');
    await expect(page.locator('input[type="hidden"][name="hearingDate"]')).toHaveValue('');
    await dateInput.blur();
    await expect(dateInput).toHaveAttribute('aria-invalid', 'true');
    await expect(dateInput).toHaveCSS('border-top-color', 'rgb(168, 56, 40)');
    await expect(page.locator('[role="alert"]').filter({ hasText: 'صيغة التاريخ' })).toBeVisible();

    let schedulePosts = 0;
    const onScheduleReq = (req: { method: () => string; url: () => string }) => {
      if (req.method() === 'POST' && req.url().includes('/matters/')) {
        schedulePosts += 1;
      }
    };
    page.on('request', onScheduleReq);
    await page.getByTestId('schedule-hearing-submit-button').click();
    await expect(dateInput).toBeFocused();
    expect(schedulePosts).toBe(0);

    for (const invalidDate of ['31/02/2026', '29/02/2025']) {
      await dateInput.fill(invalidDate);
      await expect(dateInput).toHaveAttribute('aria-invalid', 'true');
      await expect(dateInput).toHaveAttribute('data-iso-value', '');
      await expect(page.locator('[role="alert"]').filter({ hasText: 'غير موجود في التقويم' })).toBeVisible();
      await page.getByTestId('schedule-hearing-submit-button').click();
      expect(schedulePosts).toBe(0);
    }

    if (isDesktop && testInfo.project.name === 'desktop-1440') {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'validation-error.png') });
    }

    await dateInput.evaluate((el) => {
      (el as HTMLInputElement).form?.reset();
    });
    await expect(dateInput).not.toHaveAttribute('aria-invalid', 'true');
    await expect(dateInput).toHaveAttribute('data-iso-value', '2027-01-15');
    await expect(dateInput).toHaveValue(formatIsoToArabicDmy('2027-01-15'));
    page.off('request', onScheduleReq);

    // Part B: Hearing result screen (multiple date fields + min bound + nextHearingDate & task_due_0).
    await page.goto(`/hearings/${resultHearingId}/result`);
    await page.getByTestId('hearing-decision-textarea').fill('تأجيل لتقديم مذكرة الدفاع');
    await page.getByText(/نعم، يوجد موعد قادم/).click();
    await expect(page.getByRole('radio', { name: /نعم، يوجد موعد قادم/ })).toBeChecked();
    await page.getByTestId('add-task-button').click();

    const nextDateInput = page.getByTestId('next-hearing-date-input');
    const taskDueInput = page.getByTestId('task-due-0');
    await expect(nextDateInput).toBeVisible();
    await expect(taskDueInput).toBeVisible();
    await expect(page.locator('input[type="hidden"][name="nextHearingDate"]')).toHaveCount(1);
    await expect(page.locator('input[type="hidden"][name="task_due_0"]')).toHaveCount(1);

    await nextDateInput.fill('٢٥/١٢/٢٠٢٦');
    await taskDueInput.fill('٢٤/١٢/٢٠٢٦');
    await expect(nextDateInput).toHaveAttribute('data-iso-value', '2026-12-25');
    await expect(taskDueInput).toHaveAttribute('data-iso-value', '2026-12-24');

    // Out-of-bounds (< min = 2026-12-20) must show inline alert and block save-hearing-result-btn.
    await nextDateInput.fill('19/12/2026');
    await expect(nextDateInput).toHaveAttribute('aria-invalid', 'true');
    await expect(nextDateInput).toHaveAttribute('data-iso-value', '');
    await expect(page.locator('[role="alert"]').filter({ hasText: 'يجب ألا يكون قبل' })).toBeVisible();

    let resultPosts = 0;
    const onResultReq = (req: { method: () => string; url: () => string }) => {
      if (req.method() === 'POST' && req.url().includes('/result')) {
        resultPosts += 1;
      }
    };
    page.on('request', onResultReq);
    await page.getByTestId('save-hearing-result-btn').click();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(resultPosts, 'invalid/out-of-bounds nextHearingDate must block submission').toBe(0);
    page.off('request', onResultReq);
  });
  test('Escape at first calendar mount preserves the scheduling dialog and its draft @a11y', async ({ page }) => {
    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matterId}/proceedings/${proceedingId}`);
    await page.getByTestId('schedule-hearing-button').click();
    const field = page.getByTestId('schedule-hearing-date-input');
    await field.fill('2026-12-15');
    await field.blur();
    const trigger = page.getByRole('button', { name: 'فتح التقويم' }).first();
    // Exercise the first DOM turn, before the portalled layer necessarily owns Escape.
    const handled = await trigger.evaluate((button) => new Promise<boolean>((resolve) => {
      if (!(button instanceof HTMLButtonElement)) throw new Error('Expected a calendar button');
      const observer = new MutationObserver(() => {
        const id = button.getAttribute('aria-controls');
        if (!id || !document.getElementById(id)) return;
        observer.disconnect();
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        (document.activeElement ?? button).dispatchEvent(event);
        resolve(event.defaultPrevented);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      button.focus();
      button.click();
    }));
    expect(handled).toBe(true);
    await expect(page.locator('.diwan-date-sheet, .diwan-date-popover')).toBeHidden();
    await expect(page.getByTestId('schedule-hearing-submit-button')).toBeVisible();
    await expect(field).toHaveAttribute('data-iso-value', '2026-12-15');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('schedule-hearing-submit-button')).toBeHidden();
  });

  test('keyboard, RTL arrows, dropdown stability, nested modal, Escape isolation, focus restore, quick buttons & retry preservation @a11y', async ({ page }, testInfo) => {
    const isMobile = (page.viewportSize()?.width ?? 1440) < 740;
    await signInWithTotp(page, owner);

    await page.goto(`/matters/${matterId}/proceedings/${proceedingId}`);
    await page.getByTestId('schedule-hearing-button').click();

    const dateInput = page.getByTestId('schedule-hearing-date-input');
    const triggerBtn = page.getByRole('button', { name: 'فتح التقويم' }).first();
    await dateInput.fill('2026-12-15');
    await dateInput.blur();
    await expect(dateInput).toHaveAttribute('data-iso-value', '2026-12-15');

    // Open via Alt+ArrowDown; Escape closes ONLY calendar, keeping parent modal open & restoring focus.
    await dateInput.focus();
    await page.keyboard.press('Alt+ArrowDown');
    const surface = activeCalendarSurface(page, isMobile);
    await expect(surface).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(surface).toBeHidden();
    await expect(page.getByTestId('schedule-hearing-submit-button')).toBeVisible();
    await expect(dateInput).toBeFocused();

    // Reopen via trigger button.
    await triggerBtn.click();
    await expect(surface).toBeVisible();

    const weekdays = await surface.locator('.diwan-rdp-weekday').allTextContents();
    expect(weekdays).toEqual(['سبت', 'أحد', 'اثن', 'ثلاث', 'أرب', 'خميس', 'جمعة']);

    if (!isMobile) {
      const vp = page.viewportSize()!;
      const box = await surface.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(vp.width + 1);
      expect(box!.y + box!.height).toBeLessThanOrEqual(vp.height + 1);

      const centerHitInside = await surface.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return Boolean(hit && el.contains(hit));
      });
      expect(centerHitInside).toBe(true);

      if (testInfo.project.name === 'desktop-1440') {
        await page.screenshot({ path: path.join(EVIDENCE_DIR, 'nested-modal-popover.png') });
      }
    }

    // RTL arrows: ArrowLeft advances +1 day, ArrowRight moves -1 day.
    const day15 = monthDayButton(surface, '2026-12-15');
    await day15.focus();
    await page.keyboard.press('ArrowLeft');
    const focusedAfterLeft = await page.evaluate(() =>
      document.activeElement?.getAttribute('data-day-iso')
    );
    expect(focusedAfterLeft).toBe('2026-12-16');

    await page.keyboard.press('ArrowRight');
    const focusedAfterRight = await page.evaluate(() =>
      document.activeElement?.getAttribute('data-day-iso')
    );
    expect(focusedAfterRight).toBe('2026-12-15');

    // Changing month/year dropdowns must NOT overwrite or clear typed input text.
    const monthSelect = surface.getByLabel('اختر الشهر');
    const yearSelect = surface.getByLabel('اختر السنة');
    await monthSelect.selectOption('0');
    await yearSelect.selectOption('2028');
    await expect(dateInput).toHaveAttribute('data-iso-value', '2026-12-15');
    await expect(dateInput).toHaveValue(formatIsoToArabicDmy('2026-12-15'));

    await page.keyboard.press('Escape');
    await expect(surface).toBeHidden();
    await expect(page.getByTestId('schedule-hearing-submit-button')).toBeVisible();
    await expect(triggerBtn).toBeFocused();

    // Reopening preserves currently selected day's month (December 2026), and re-clicking
    // the already-selected day closes the surface cleanly without clearing the value (A11y #7).
    await triggerBtn.click();
    await expect(surface).toBeVisible();
    await expect(monthDayButton(surface, '2026-12-15')).toBeVisible();
    await monthDayButton(surface, '2026-12-15').click();
    await expect(surface).toBeHidden();
    await expect(dateInput).toHaveAttribute('data-iso-value', '2026-12-15');
    await triggerBtn.click();
    await expect(surface).toBeVisible();

    const today = getCairoTodayDateString();
    const tomorrow = addCairoDays(today, 1);

    await surface.getByRole('button', { name: 'غدًا', exact: true }).click();
    await expect(surface).toBeHidden();
    await expect(page.getByTestId('schedule-hearing-submit-button')).toBeVisible();
    await expect(dateInput).toHaveAttribute('data-iso-value', tomorrow);

    await triggerBtn.click();
    await surface.getByRole('button', { name: 'اليوم', exact: true }).click();
    await expect(surface).toBeHidden();
    await expect(dateInput).toHaveAttribute('data-iso-value', today);

    // Failed submit -> retry state preserves date and disables input while frozen.
    await dateInput.fill('2026-12-27');
    await dateInput.blur();
    let aborted = false;
    await page.route('**/matters/**', async (route) => {
      if (route.request().method() === 'POST' && !aborted) {
        aborted = true;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await page.getByTestId('schedule-hearing-submit-button').click();
    await expect(page.getByTestId('schedule-hearing-retry-banner')).toBeVisible();
    await expect(dateInput).toHaveAttribute('data-iso-value', '2026-12-27');
    await expect(dateInput).toBeDisabled();
    await page.getByTestId('schedule-hearing-start-new-button').first().click();
    await page.unroute('**/matters/**');

    // Optional Clear (مسح) on Tasks create modal works without submitting.
    await page.goto('/tasks');
    await page.getByTestId('new-task-button').click();
    const taskDateInput = page.getByTestId('task-due-date-input');
    const taskTrigger = page.getByRole('button', { name: 'فتح التقويم' }).first();
    await taskTrigger.click();
    await expect(surface).toBeVisible();
    await surface.getByRole('button', { name: 'اليوم', exact: true }).click();
    await expect(taskDateInput).toHaveAttribute('data-iso-value', today);
    await taskTrigger.click();
    await expect(surface).toBeVisible();
    await surface.getByRole('button', { name: 'مسح', exact: true }).click();
    await expect(surface).toBeHidden();
    await expect(taskDateInput).toHaveAttribute('data-iso-value', '');
    await expect(taskDateInput).toHaveValue('');
    await expect(page.getByTestId('task-submit-button')).toBeVisible();
  });

  test('real persistence round trips, agenda zero-fetch invalid input, finance approve block, and range cancel/apply', async ({ page }, testInfo) => {
    await signInWithTotp(page, owner);
    const prisma = getPrismaClient();

    // 1. Agenda: typing partial invalid text triggers ZERO /api/agenda fetches; month grid stays intact.
    await page.goto('/agenda');
    await expect(page.getByTestId('agenda-view')).toBeVisible();
    let agendaFetches = 0;
    const onAgendaReq = (req: { url: () => string }) => {
      if (req.url().includes('/api/agenda?')) {
        agendaFetches += 1;
      }
    };
    page.on('request', onAgendaReq);
    const agendaInput = page.getByTestId('agenda-date-input');
    const initialAnchor = await agendaInput.inputValue();
    expect(initialAnchor).not.toBe('');
    await agendaInput.clear();
    await agendaInput.blur();
    await expect(agendaInput).toHaveValue(initialAnchor);
    await expect(agendaInput).not.toHaveAttribute('aria-invalid', 'true');
    await agendaInput.click();
    await agendaInput.fill('25/12');
    await expect(agendaInput).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('[role="alert"]').filter({ hasText: 'صيغة التاريخ' })).toHaveCount(0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(agendaFetches).toBe(0);
    await agendaInput.blur();
    await expect(agendaInput).toHaveAttribute('aria-invalid', 'true');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(agendaFetches).toBe(0);
    page.off('request', onAgendaReq);

    const agendaResPromise = page.waitForResponse((r) => r.url().includes('/api/agenda?'));
    await agendaInput.fill('2026-12-22');
    await agendaInput.blur();
    await agendaResPromise;
    await expect(page).toHaveURL(/2026-12-22/);
    await page.getByTestId('agenda-view-month').click();
    await expect(page.locator('[data-testid^="agenda-month-day-"]').first()).toBeVisible();

    // 2. Hearing schedule -> submit -> reload -> DB date matches exact ISO.
    await page.goto(`/matters/${matterId}/proceedings/${proceedingId}`);
    await page.getByTestId('schedule-hearing-button').click();
    await page.getByTestId('schedule-hearing-date-input').fill('٢٨/١٢/٢٠٢٦');
    await page.getByTestId('schedule-hearing-purpose-input').fill(`جلسة بقاء ${runId}`);
    await page.getByTestId('schedule-hearing-submit-button').click();
    await expect(page.getByTestId('schedule-hearing-submit-button')).toBeHidden();
    const savedHearing = await prisma.hearing.findFirstOrThrow({
      where: { proceedingId, purpose: `جلسة بقاء ${runId}` },
    });
    createdHearingIds.push(savedHearing.id);
    expect(savedHearing.hearingDate.toISOString()).toBe('2026-12-28T00:00:00.000Z');
    expect(savedHearing.hearingTime).toBeNull();
    await page.reload();
    await expect(page.getByText(formatHearingDateDisplay('2026-12-28')).first()).toBeVisible();

    // 3. Deadline draft stale-error reset check + creation -> reload -> exact date in DB & UI.
    await page.goto('/deadlines');
    await page.getByTestId('new-deadline-button').click();
    await page.locator('#deadline-date-input').fill('31/02/2026');
    await expect(page.locator('[role="alert"]').filter({ hasText: 'غير موجود في التقويم' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('save-deadline-draft-button')).toBeHidden();
    await page.getByTestId('new-deadline-button').click();
    await expect(page.locator('#deadline-date-input')).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('[role="alert"]').filter({ hasText: 'غير موجود في التقويم' })).toHaveCount(0);

    await page.getByTestId('deadline-title-input').fill(`موعد مسودة تقويم ${runId}`);
    await page.getByTestId('deadline-matter-select').selectOption(matterId);
    await page.locator('#deadline-date-input').fill('٢٩/١٢/٢٠٢٦');
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page.getByTestId('save-deadline-draft-button')).toBeHidden();
    const savedDeadline = await prisma.deadline.findFirstOrThrow({
      where: { matterId, title: `موعد مسودة تقويم ${runId}` },
    });
    createdDeadlineIds.push(savedDeadline.id);
    expect(savedDeadline.dueDate?.toISOString()).toBe('2026-12-29T00:00:00.000Z');
    await page.reload();
    await expect(page.getByText(`موعد مسودة تقويم ${runId}`).first()).toBeVisible();

    // 4. Finance: draft-date-input rendered + non-form approve-tx-date invalid-date blocks submit & resets on reopen.
    await page.goto('/finance');
    await page.getByTestId('toggle-draft-agreement-button').click();
    await expect(page.getByTestId('draft-date-input')).toHaveAttribute('type', 'text');
    await page.getByTestId('toggle-draft-agreement-button').click();

    await page.getByTestId(`open-approve-agreement-${draftAgreementId}`).click();
    const approveDateInput = page.locator('#approve-tx-date');
    await expect(approveDateInput).toBeVisible();
    let financePosts = 0;
    const onFinanceReq = (req: { method: () => string; url: () => string }) => {
      if (req.method() === 'POST' && req.url().includes('/finance')) {
        financePosts += 1;
      }
    };
    page.on('request', onFinanceReq);
    await approveDateInput.fill('31/02/2026');
    await page.getByTestId(`confirm-approve-agreement-${draftAgreementId}`).click();
    await expect(page.locator('[role="alert"]').first()).toBeVisible();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(financePosts).toBe(0);
    page.off('request', onFinanceReq);

    await page.getByTestId(`open-approve-agreement-${draftAgreementId}`).click();
    await expect(approveDateInput).toBeHidden();
    await page.getByTestId(`open-approve-agreement-${draftAgreementId}`).click();
    await expect(approveDateInput).toBeVisible();
    await expect(approveDateInput).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('[role="alert"]').filter({ hasText: 'غير موجود في التقويم' })).toHaveCount(0);

    // 5. Court Roll range picker: Cancel/Escape triggers ZERO fetches; apply inclusive [d, d] sends both endpoints.
    await page.goto('/agenda/court-roll');
    await page.getByTestId('court-roll-preset-custom').click();
    const crFrom = page.getByTestId('court-roll-date-from');
    const crTo = page.getByTestId('court-roll-date-to');
    await expect(crFrom).toBeVisible();
    const initialCrFrom = await crFrom.getAttribute('data-iso-value');
    const initialCrTo = await crTo.getAttribute('data-iso-value');
    const safeRange = pickTwoSafeDaysInSameMonth(initialCrFrom || getCairoTodayDateString());

    let crFetches = 0;
    const crBodies: Array<Record<string, unknown>> = [];
    const onCrReq = (req: { method: () => string; url: () => string; postData: () => string | null }) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/agenda/court-roll')) {
        crFetches += 1;
        const raw = req.postData();
        if (raw) crBodies.push(JSON.parse(raw) as Record<string, unknown>);
      }
    };
    page.on('request', onCrReq);

    const crRangeTrigger = page.getByRole('button', { name: 'اختيار الفترة من التقويم' });
    const popover = page.locator('.diwan-date-popover');

    // Alt+ArrowDown inside ArabicDateRangeField restores focus to the opener input, not the trigger button (A11y #9).
    await crFrom.focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expect(popover).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await expect(crFrom).toBeFocused();
    expect(crFetches).toBe(0);

    await crRangeTrigger.click();
    await expect(popover).toBeVisible();
    if (testInfo.project.name === 'desktop-1440') {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'desktop-range-popover.png') });
    }
    await monthDayButton(popover, safeRange.first).click();
    await monthDayButton(popover, safeRange.second).click();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    expect(crFetches).toBe(0);
    await expect(crFrom).toHaveAttribute('data-iso-value', initialCrFrom ?? '');
    await expect(crTo).toHaveAttribute('data-iso-value', initialCrTo ?? '');

    await crRangeTrigger.click();
    await monthDayButton(popover, safeRange.first).click();
    await popover.getByRole('button', { name: 'إلغاء' }).click();
    await expect(popover).toBeHidden();
    expect(crFetches).toBe(0);
    await expect(crFrom).toHaveAttribute('data-iso-value', initialCrFrom ?? '');
    await expect(crTo).toHaveAttribute('data-iso-value', initialCrTo ?? '');

    await crRangeTrigger.click();
    await monthDayButton(popover, safeRange.sameDay).click();
    await monthDayButton(popover, safeRange.sameDay).click();
    await popover.getByRole('button', { name: 'تطبيق النطاق' }).click();
    await expect(crFrom).toHaveAttribute('data-iso-value', safeRange.sameDay);
    await expect(crTo).toHaveAttribute('data-iso-value', safeRange.sameDay);
    const crResPromise = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/agenda/court-roll')
    );
    await page.getByTestId('court-roll-apply-custom-button').click();
    await crResPromise;
    expect(crBodies.at(-1)?.dateFrom).toBe(safeRange.sameDay);
    expect(crBodies.at(-1)?.dateTo).toBe(safeRange.sameDay);
    page.off('request', onCrReq);

    // 6. Reports (HEARING_LIST) range picker: Cancel/Escape zero fetches; apply [d, d] sends both endpoints.
    await page.goto('/reports');
    await page.getByTestId('report-type-HEARING_LIST').click();
    const rpFrom = page.getByTestId('filter-date-from');
    const rpTo = page.getByTestId('filter-date-to');
    await expect(rpFrom).toBeVisible();
    const initialRpFrom = await rpFrom.getAttribute('data-iso-value');
    const initialRpTo = await rpTo.getAttribute('data-iso-value');
    const rpSafe = pickTwoSafeDaysInSameMonth(initialRpFrom || getCairoTodayDateString());

    let rpFetches = 0;
    const rpBodies: Array<Record<string, unknown>> = [];
    const onRpReq = (req: { method: () => string; url: () => string; postData: () => string | null }) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/reports/preview')) {
        rpFetches += 1;
        const raw = req.postData();
        if (raw) rpBodies.push(JSON.parse(raw) as Record<string, unknown>);
      }
    };
    page.on('request', onRpReq);

    const rpRangeTrigger = page.getByRole('button', { name: 'اختيار الفترة من التقويم' });
    await rpRangeTrigger.click();
    await expect(popover).toBeVisible();
    await monthDayButton(popover, rpSafe.first).click();
    await monthDayButton(popover, rpSafe.second).click();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    expect(rpFetches).toBe(0);
    await expect(rpFrom).toHaveAttribute('data-iso-value', initialRpFrom ?? '');
    await expect(rpTo).toHaveAttribute('data-iso-value', initialRpTo ?? '');

    await rpRangeTrigger.click();
    await monthDayButton(popover, rpSafe.sameDay).click();
    await monthDayButton(popover, rpSafe.sameDay).click();
    await popover.getByRole('button', { name: 'تطبيق النطاق' }).click();
    await expect(rpFrom).toHaveAttribute('data-iso-value', rpSafe.sameDay);
    await expect(rpTo).toHaveAttribute('data-iso-value', rpSafe.sameDay);

    const rpResPromise = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/reports/preview')
    );
    await page.getByTestId('preview-report-button').click();
    await rpResPromise;
    expect(rpBodies.at(-1)?.dateFrom).toBe(rpSafe.sameDay);
    expect(rpBodies.at(-1)?.dateTo).toBe(rpSafe.sameDay);
    page.off('request', onRpReq);
  });
  test('responsive 390/768/1440, 320px reflow, 200% zoom, mobile bottom sheets, print CSS & console cleanliness @responsive @mobile @tablet', async ({ page }, testInfo) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    const originalViewport = page.viewportSize() ?? { width: 1440, height: 900 };
    const isMobile = originalViewport.width < 740;

    await signInWithTotp(page, owner);

    await page.goto('/tasks');
    await page.getByTestId('new-task-button').click();
    await page.getByRole('button', { name: 'فتح التقويم' }).first().click();

    const surface = activeCalendarSurface(page, isMobile);
    await expect(surface).toBeVisible();

    if (isMobile) {
      await expect(page.locator('.diwan-date-popover')).toHaveCount(0);
      await expect(surface).toHaveAttribute('aria-modal', 'true');
      const hasSafeAreaClass = await surface.evaluate((el) =>
        el.className.includes('safe-area-inset-bottom')
      );
      expect(hasSafeAreaClass).toBe(true);

      const touchTargets = await surface.evaluate((el) => {
        const buttons = Array.from(el.querySelectorAll('button')).filter(
          (b) => (b as HTMLElement).offsetParent !== null
        );
        return buttons.slice(0, 12).map((b) => {
          const r = b.getBoundingClientRect();
          return { text: b.getAttribute('aria-label') || b.textContent?.trim(), w: r.width, h: r.height };
        });
      });
      for (const target of touchTargets) {
        expect(target.w, `width of ${target.text}`).toBeGreaterThanOrEqual(43.5);
        expect(target.h, `height of ${target.text}`).toBeGreaterThanOrEqual(43.5);
      }

      if (testInfo.project.name === 'mobile-390') {
        await page.screenshot({ path: path.join(EVIDENCE_DIR, 'mobile-bottom-sheet.png') });
      }
    } else if (testInfo.project.name === 'desktop-1440') {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'desktop-popover.png') });
    }

    // Print CSS must hide calendar trigger buttons, hints, and open popover/sheet.
    // Use CSS locators because display:none removes elements from the ARIA tree under print media.
    expect(await page.locator('button[aria-label="فتح التقويم"]').count()).toBeGreaterThan(0);
    expect(await page.locator('[id$="-date-hint"]').count()).toBeGreaterThan(0);
    await page.emulateMedia({ media: 'print' });
    await expect(surface).toBeHidden();
    const triggerHiddenInPrint = await page
      .locator('button[aria-label="فتح التقويم"]')
      .first()
      .evaluate((el) => getComputedStyle(el).display === 'none');
    expect(triggerHiddenInPrint).toBe(true);
    const hintHiddenInPrint = await page
      .locator('[id$="-date-hint"]')
      .first()
      .evaluate((el) => getComputedStyle(el).display === 'none');
    expect(hintHiddenInPrint).toBe(true);
    await page.emulateMedia({ media: 'screen' });
    await page.keyboard.press('Escape');

    // Court Roll custom range responsiveness + mobile range bottom sheet.
    await page.goto('/agenda/court-roll');
    await page.getByTestId('court-roll-preset-custom').click();
    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1
    );
    expect(noOverflow).toBe(true);

    await page.getByRole('button', { name: 'اختيار الفترة من التقويم' }).click();
    const rangeSurface = isMobile
      ? page.locator('[role="dialog"][aria-modal="true"]').filter({
          has: page.getByRole('button', { name: 'تطبيق النطاق' }),
        })
      : page.locator('.diwan-date-popover');
    await expect(rangeSurface).toBeVisible();
    if (testInfo.project.name === 'mobile-390') {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'mobile-range-sheet.png') });
    }
    await page.keyboard.press('Escape');

    // 320px reflow check with open range sheet.
    await page.setViewportSize({ width: 320, height: 740 });
    await page.getByRole('button', { name: 'اختيار الفترة من التقويم' }).click();
    const sheet320 = page.locator('[role="dialog"][aria-modal="true"]').filter({
      has: page.getByRole('button', { name: 'تطبيق النطاق' }),
    });
    await expect(sheet320).toBeVisible();
    const noOverflow320 = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1
    );
    expect(noOverflow320).toBe(true);
    await expectCalendarToFit(sheet320);
    await page.keyboard.press('Escape');
    await page.setViewportSize(originalViewport);

    // 200% root text zoom check.
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '32px';
    });
    await page.getByRole('button', { name: 'اختيار الفترة من التقويم' }).click();
    const zoomedSurface = isMobile
      ? page.locator('[role="dialog"][aria-modal="true"]').filter({
          has: page.getByRole('button', { name: 'تطبيق النطاق' }),
        })
      : page.locator('.diwan-date-popover');
    await expect(zoomedSurface).toBeVisible();
    const zoomedGridVisible = await zoomedSurface.locator('.diwan-rdp-month-grid').isVisible();
    expect(zoomedGridVisible).toBe(true);
    await zoomedSurface.evaluate(async (el) => {
      void (el as HTMLElement).offsetWidth;
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const anims = el.getAnimations({ subtree: true });
      await Promise.allSettled(anims.map((a) => a.finished));
    });
    await expectCalendarToFit(zoomedSurface);
    const headers = zoomedSurface.locator('th');
    expect(new Set(await headers.evaluateAll((cells) =>
      cells.map((cell) => cell.getAttribute('aria-label') || '')
    )).size).toBe(7);
    if (isMobile) {
      const marks = await headers.evaluateAll((cells) =>
        cells.map((cell) => getComputedStyle(cell, '::before').content)
      );
      expect(new Set(marks).size).toBe(7);
    }
    const zoomedBox = await zoomedSurface.boundingBox();
    expect(zoomedBox).not.toBeNull();
    expect(zoomedBox!.y).toBeGreaterThanOrEqual(-1);
    expect(zoomedBox!.y + zoomedBox!.height).toBeLessThanOrEqual(originalViewport.height + 1);
    if (testInfo.project.name === 'desktop-1440') {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'zoom-200.png') });
    } else if (testInfo.project.name === 'mobile-390') {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, 'mobile-zoom-200.png') });
    }
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    expect(pageErrors, `unexpected pageerrors: ${pageErrors.join('; ')}`).toEqual([]);
    const hydrationErrors = consoleErrors.filter((m) =>
      /hydrat|did not match|server rendered/i.test(m)
    );
    expect(hydrationErrors, `hydration errors: ${hydrationErrors.join('; ')}`).toEqual([]);
    expect(consoleErrors, `unexpected console.error: ${consoleErrors.join('; ')}`).toEqual([]);
  });

  test('Cairo DST transition dates and leap day remain identical across device timezones @dst @timezone', async ({ page }) => {
    const isMobile = (page.viewportSize()?.width ?? 1440) < 740;
    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matterId}/proceedings/${proceedingId}`);
    await page.getByTestId('schedule-hearing-button').click();

    const dateInput = page.getByTestId('schedule-hearing-date-input');
    const triggerBtn = page.getByRole('button', { name: 'فتح التقويم' }).first();

    for (const iso of ['2026-04-24', '2026-10-29', '2028-02-29']) {
      await dateInput.fill(iso);
      await dateInput.blur();
      await expect(dateInput).toHaveAttribute('data-iso-value', iso);
      await expect(dateInput).toHaveValue(formatIsoToArabicDmy(iso));
      await expect(page.locator('input[type="hidden"][name="hearingDate"]')).toHaveValue(iso);

      await triggerBtn.click();
      const surface = activeCalendarSurface(page, isMobile);
      await expect(surface).toBeVisible();
      const selectedDay = monthDayButton(surface, iso);
      await expect(selectedDay).toBeVisible();
      await expect(selectedDay).toHaveText(toArabicIndicDigits(Number(getIsoDayNumber(iso))));
      await expect(selectedDay.locator('..')).toHaveClass(/diwan-rdp-selected/);
      await page.keyboard.press('Escape');
    }
  });

  test('measures desktop popover opening animation under normal vs reduced motion', async ({ page }) => {
    test.skip((page.viewportSize()?.width ?? 1440) < 740, 'Desktop popover animation check only');
    await signInWithTotp(page, owner);
    await page.goto('/tasks');
    await page.getByTestId('new-task-button').click();

    const measurePopoverOpen = async () =>
      page.evaluate(async () => {
        const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) => b.getAttribute('aria-label') === 'فتح التقويم'
        );
        if (!trigger) throw new Error('Calendar trigger button not found');

        return new Promise<{
          animCount: number;
          durations: number[];
          names: string[];
          computedAnimationName: string;
          computedAnimationDuration: string;
        }>((resolve) => {
          const observer = new MutationObserver(() => {
            const pop = document.querySelector<HTMLElement>('.diwan-date-popover');
            if (!pop) return;
            observer.disconnect();
            void pop.offsetWidth;
            requestAnimationFrame(() => {
              const style = getComputedStyle(pop);
              const anims = pop.getAnimations({ subtree: true });
              resolve({
                animCount: anims.length,
                durations: anims.map((a) => {
                  const t = a.effect?.getComputedTiming();
                  return typeof t?.duration === 'number' ? t.duration : 0;
                }),
                names: anims.map((a) => (a instanceof CSSAnimation ? a.animationName : 'waapi')),
                computedAnimationName: style.animationName,
                computedAnimationDuration: style.animationDuration,
              });
            });
          });
          observer.observe(document.body, { childList: true, subtree: true });
          trigger.click();
        });
      });

    const normal = await measurePopoverOpen();
    expect(normal.names).toContain('diwanDatePopoverIn');
    expect(normal.computedAnimationName).toContain('diwanDatePopoverIn');
    const popDuration = normal.durations[normal.names.indexOf('diwanDatePopoverIn')];
    expect(popDuration).toBeGreaterThanOrEqual(150);
    expect(popDuration).toBeLessThanOrEqual(200);
    await page.keyboard.press('Escape');
    await expect(page.locator('.diwan-date-popover')).toBeHidden();

    await page.evaluate(() => {
      document.documentElement.setAttribute('data-diwan-reduced-motion', 'true');
    });
    const appReduced = await measurePopoverOpen();
    expect(appReduced.names).not.toContain('diwanDatePopoverIn');
    expect(appReduced.computedAnimationName).toBe('none');
    expect(appReduced.durations.every((d) => d === 0)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('.diwan-date-popover')).toBeHidden();

    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-diwan-reduced-motion');
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const osReduced = await measurePopoverOpen();
    expect(osReduced.names).not.toContain('diwanDatePopoverIn');
    expect(osReduced.computedAnimationName).toBe('none');
    expect(osReduced.durations.every((d) => d === 0)).toBe(true);
  });
});
