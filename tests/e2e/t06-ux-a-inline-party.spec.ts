import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { normalizeArabicText } from '@/lib/normalization';
import { deleteAuditEventsForTest } from '../helpers/test-db';
import {
  seedT04Owner,
  deleteT04Owner,
  revokeAllSessionsForUser,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import { cleanupPartyFixtures, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { cleanupMatterFixtures } from '../helpers/matter-test-helper';

/**
 * Swarm A (fix/t20-ux-forms) — Full Green-Phase Inline Party Creation Suite
 *
 * Covers:
 * - A3-GREEN-1: Empty/no-matches & near-matches inline CTA on /matters/new (no target="_blank")
 * - A3-GREEN-2: Distinct search error state + «إعادة البحث» retry on /matters/new & Parties tab
 * - A3-GREEN-3: Person (Arabic-Indic digits) & Organization (Western digits + optional fields) inline creation
 * - A3-GREEN-4: Duplicate detection — select existing (0 writes) vs confirm distinct (1 write)
 * - A3-GREEN-5: Save & select inline on /matters/new — exact DB state, preserves unsaved form, no nested forms
 * - A3-GREEN-6: Cancel matter after inline creation keeps party in directory
 * - A3-GREEN-7: /matters/{matterId} Parties tab inline creation for OPPONENT, OTHER, and CLIENT
 * - A3-GREEN-8: Layered Escape/Cancel with ConfirmModal keeping inline edits on Cancel/Escape
 * - A3-GREEN-9: Duplicate-check failure blocks bypass, abort+retry, double-submit, and session expiry recovery
 * - A3-GREEN-10: Standalone /parties/new and /parties/[id]/edit regression
 * - A3-GREEN-11 (@responsive @a11y @mobile @tablet): 390/768/1440 + 200% zoom + keyboard + 44x44 targets
 */

const EVIDENCE_DIR = path.resolve(process.cwd(), 'work', 'evidence');

test.describe('T20 UX-A Inline Party Creation Suite @matters @ux-a', () => {
  let owner: T04Owner;
  const runId = crypto.randomUUID().slice(0, 6);
  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];

  async function cleanupOwnedParties() {
    const prisma = getPrismaClient();
    const ownerParties = await prisma.party.findMany({
      where: { createdById: owner.id },
      select: { id: true },
    });
    const allIds = Array.from(new Set([...createdPartyIds, ...ownerParties.map((p) => p.id)]));
    if (allIds.length > 0) {
      await cleanupPartyFixtures(prisma, allIds);
    }
  }

  async function assertCreatedPartyDbIntegrity(partyId: string) {
    const prisma = getPrismaClient();
    expect(await prisma.party.count({ where: { id: partyId } })).toBe(1);
    expect(
      await prisma.auditEvent.count({
        where: { entityType: 'Party', entityId: partyId, action: 'CREATE_PARTY' },
      })
    ).toBe(1);
    expect(
      await prisma.idempotencyRecord.count({
        where: { actorId: owner.id, resultId: partyId, status: 'COMPLETED' },
      })
    ).toBe(1);
  }

  test.beforeAll(async () => {
    setupTestEncryptionKeys();
    owner = await seedT04Owner({ label: `uxa-t06-${runId}`, name: `أحمد المحامي UX-A ${runId}` });
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    try {
      const ownerMatters = await prisma.matter.findMany({
        where: { createdById: owner.id },
        select: { id: true },
      });
      const allMatterIds = Array.from(new Set([...createdMatterIds, ...ownerMatters.map((m) => m.id)]));
      if (allMatterIds.length > 0) {
        await cleanupMatterFixtures(prisma, allMatterIds);
      }
      if (owner?.id) {
        await cleanupOwnedParties();
        await deleteAuditEventsForTest(prisma, { userId: owner.id });
        await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
        await deleteT04Owner(owner.id);
      } else if (createdPartyIds.length > 0) {
        await cleanupPartyFixtures(prisma, createdPartyIds);
      }
    } finally {
      await closeDbPool();
    }
  });

  test('A3-GREEN-1: /matters/new offers same-tab «إضافة موكل جديد» on no-matches and near-matches', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const existingName = `طارق عبد الرحمن النجار ${runId}`;
    const existing = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: existingName,
        nameNormalized: normalizeArabicText(existingName),
        primaryPhone: '01055511223',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdPartyIds.push(existing.id);

    const missingQuery = `موكل غير موجود لاختبار UX-A ${runId}`;

    await signInWithTotp(page, owner);
    await page.goto('/matters/new');

    await page.getByTestId('client-search-input').fill(missingQuery);
    const emptyState = page.getByTestId('client-search-empty-state');
    await expect(emptyState).toBeVisible();
    await expect(emptyState).toContainText(/لم يتم العثور على أطراف مطابقة/);
    await expect(page.locator('a[href="/parties/new"][target="_blank"]')).toHaveCount(0);

    const openBtn = page.getByTestId('open-inline-create-client-button');
    await expect(openBtn).toBeVisible();
    await expect(openBtn).toHaveAccessibleName('إضافة موكل جديد');
    await openBtn.click();

    const dialog = page.getByRole('dialog', { name: 'إضافة موكل جديد' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('inline-party-name-input')).toHaveValue(missingQuery);
    expect(page.url()).toContain('/matters/new');
    expect(page.context().pages()).toHaveLength(1);
    await dialog.getByTestId('inline-party-cancel-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await page.getByTestId('client-search-input').fill(`طارق عبد الرحمن النجار ${runId}`);
    await expect(page.getByTestId(`select-client-option-${existing.id}`)).toBeVisible();
    await expect(page.getByTestId('open-inline-create-client-button')).toBeVisible();
  });

  test('A3-GREEN-2: search errors are distinct from empty state and retry button recovers cleanly', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const matter = await prisma.matter.create({
      data: {
        fileCode: `UXA-SE-${runId}`,
        title: `ملف اختبار خطأ البحث ${runId}`,
        kind: 'LITIGATION',
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdMatterIds.push(matter.id);

    await signInWithTotp(page, owner);
    await page.goto('/matters/new');

    let failOnce = true;
    await page.route('**/matters/new', async (route) => {
      if (route.request().method() === 'POST' && failOnce) {
        failOnce = false;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.getByTestId('client-search-input').fill(`بحث فاشل مؤقتاً ${runId}`);
    await expect(page.getByTestId('client-search-error')).toBeVisible();
    await expect(page.getByTestId('client-search-empty-state')).toHaveCount(0);
    await page.getByTestId('retry-client-search-button').click();
    await expect(page.getByTestId('client-search-error')).toHaveCount(0);
    await expect(page.getByTestId('client-search-empty-state')).toBeVisible();
    await page.unroute('**/matters/new');

    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-parties').click();
    await page.getByTestId('open-add-party-modal').click();

    let failPartyOnce = true;
    await page.route(`**/matters/${matter.id}`, async (route) => {
      if (route.request().method() === 'POST' && failPartyOnce) {
        failPartyOnce = false;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.getByTestId('party-search-input').fill(`بحث خصم فاشل ${runId}`);
    await expect(page.getByTestId('party-search-error')).toBeVisible();
    await expect(page.getByTestId('party-search-empty-state')).toHaveCount(0);
    await page.getByTestId('retry-party-search-button').click();
    await expect(page.getByTestId('party-search-error')).toHaveCount(0);
    await expect(page.getByTestId('party-search-empty-state')).toBeVisible();
    await page.unroute(`**/matters/${matter.id}`);
  });

  test('A3-GREEN-3: person (Arabic-Indic phone) and organization (Western phone + optional fields) inline creation', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    await signInWithTotp(page, owner);
    await page.goto('/matters/new');

    const personName = `سامي محمود عبد الله الشربيني الطويل ${runId}`;
    await page.getByTestId('client-search-input').fill(personName);
    await page.getByTestId('open-inline-create-client-button').click();
    let dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-phone-input').fill('٠١٠٩٨٧٦٥٤٣٢');
    await dialog.getByTestId('inline-party-submit-button').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    const selectedCard = page.getByTestId('selected-client-card');
    await expect(selectedCard).toContainText(personName);
    const phoneBdi = selectedCard.locator('bdi[dir="ltr"]');
    await expect(phoneBdi).toHaveText('٠١٠٩٨٧٦٥٤٣٢');

    const savedPerson = await prisma.party.findFirstOrThrow({
      where: { createdById: owner.id, name: personName },
    });
    expect(savedPerson.kind).toBe('PERSON');
    createdPartyIds.push(savedPerson.id);

    await page.getByTestId('remove-selected-client-button').click();
    await expect(page.getByTestId('client-search-input')).toBeFocused();
    const orgName = `شركة الدلتا للاستشارات والتوريدات الهندسية ${runId}`;
    await page.getByTestId('client-search-input').fill(orgName);
    await page.getByTestId('open-inline-create-client-button').click();
    dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-kind-organization').check();
    await dialog.getByTestId('inline-party-phone-input').fill('01234567890');
    await dialog.getByTestId('inline-party-optional-toggle').click();
    await dialog.getByTestId('inline-party-email-input').fill('delta@office.test');
    await dialog.getByTestId('inline-party-address-input').fill('15 شارع قصر النيل، القاهرة');
    await dialog.getByTestId('inline-party-notes-input').fill('موكل شركة تجارية');
    await dialog.getByTestId('inline-party-submit-button').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('selected-client-card')).toContainText(orgName);
    const savedOrg = await prisma.party.findFirstOrThrow({
      where: { createdById: owner.id, name: orgName },
    });
    expect(savedOrg.kind).toBe('ORGANIZATION');
    expect(savedOrg.email).toBe('delta@office.test');
    createdPartyIds.push(savedOrg.id);
  });

  test('A3-GREEN-4: duplicate detection supports selecting existing match (0 writes) or confirming distinct party', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const dupName = `خالد إبراهيم مصطفى ${runId}`;
    const existing = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: dupName,
        nameNormalized: normalizeArabicText(dupName),
        primaryPhone: '01122334455',
        primaryPhoneNormalized: '01122334455',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdPartyIds.push(existing.id);

    await signInWithTotp(page, owner);
    await page.goto('/matters/new');
    await page.getByTestId('open-inline-create-client-button').click();
    let dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-name-input').fill(dupName);
    await dialog.getByTestId('inline-party-submit-button').click();

    const dupBanner = dialog.getByTestId('inline-party-duplicate-banner');
    await expect(dupBanner).toBeVisible();
    await expect(dupBanner).toBeFocused();
    await dupBanner.getByTestId(`inline-party-select-existing-${existing.id}`).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('selected-client-card')).toContainText(dupName);
    expect(await prisma.party.count({ where: { nameNormalized: normalizeArabicText(dupName) } })).toBe(1);

    await page.getByTestId('remove-selected-client-button').click();
    await page.getByTestId('open-inline-create-client-button').click();
    dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-name-input').fill(dupName);
    await dialog.getByTestId('inline-party-submit-button').click();
    await expect(dialog.getByTestId('inline-party-duplicate-banner')).toBeVisible();
    await dialog.getByTestId('inline-party-confirm-distinct').click();

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('inline-created-client-note')).toBeVisible();
    expect(await prisma.party.count({ where: { nameNormalized: normalizeArabicText(dupName) } })).toBe(2);
  });
  test('A3-GREEN-5: save & select inline on /matters/new preserves unsaved fields, zero nested forms, and creates MatterParty on final save', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const matterTitle = `دعوى حفظ موكل فوري ${runId}`;
    const matterSummary = `ملخص وقائع محفوظ أثناء فتح نافذة الموكل ${runId}`;
    const clientName = `محمود حسن فؤاد الشناوي ${runId}`;

    await signInWithTotp(page, owner);
    await page.goto('/matters/new');

    await page.getByTestId('matter-title-input').fill(matterTitle);
    await page.getByTestId('matter-summary-textarea').fill(matterSummary);
    await page.getByTestId('client-search-input').fill(clientName);
    await page.getByTestId('open-inline-create-client-button').click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const isNestedForm = await dialog
      .getByTestId('inline-party-form')
      .evaluate((form) => Boolean(form.parentElement?.closest('form')));
    expect(isNestedForm).toBe(false);

    await dialog.getByTestId('inline-party-submit-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('diwan-toast')).toContainText('تم حفظ الموكل');
    await expect(page.getByTestId('remove-selected-client-button')).toBeFocused();
    await expect(page.getByTestId('inline-created-client-note')).toBeVisible();
    await expect(page.getByTestId('matter-title-input')).toHaveValue(matterTitle);
    await expect(page.getByTestId('matter-summary-textarea')).toHaveValue(matterSummary);
    expect(page.url()).toContain('/matters/new');
    expect(page.context().pages()).toHaveLength(1);

    const createdParty = await prisma.party.findFirstOrThrow({
      where: { createdById: owner.id, name: clientName },
    });
    createdPartyIds.push(createdParty.id);
    expect(
      await prisma.auditEvent.count({
        where: { entityType: 'Party', entityId: createdParty.id },
      })
    ).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.idempotencyRecord.count({
        where: { actorId: owner.id, resultId: createdParty.id, status: 'COMPLETED' },
      })
    ).toBe(1);
    expect(await prisma.matter.count({ where: { title: matterTitle } })).toBe(0);
    expect(await prisma.matterParty.count({ where: { partyId: createdParty.id } })).toBe(0);

    await page.getByTestId('matter-submit-button').click();
    await expect(page).toHaveURL(/\/matters\/[a-f0-9-]+$/);
    const matterId = page.url().split('/').pop()!;
    createdMatterIds.push(matterId);

    expect(await prisma.party.count({ where: { id: createdParty.id } })).toBe(1);
    const link = await prisma.matterParty.findFirstOrThrow({
      where: { matterId, partyId: createdParty.id },
    });
    expect(link.role).toBe('CLIENT');
  });

  test('A3-GREEN-6: cancelling matter creation after inline party save keeps party in directory', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const orphanName = `موكل محفوظ بعد إلغاء الملف ${runId}`;

    await signInWithTotp(page, owner);
    await page.goto('/matters/new');
    await page.getByTestId('client-search-input').fill(orphanName);
    await page.getByTestId('open-inline-create-client-button').click();
    await page.getByRole('dialog').getByTestId('inline-party-submit-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    page.once('dialog', (d) => d.accept());
    await page.getByRole('link', { name: 'إلغاء والعودة' }).click();
    await expect(page).toHaveURL(/\/matters$/);

    const saved = await prisma.party.findFirstOrThrow({
      where: { createdById: owner.id, name: orphanName },
    });
    createdPartyIds.push(saved.id);
    await page.goto(`/parties/${saved.id}`);
    await expect(page.locator('h1')).toContainText(orphanName);
  });

  test('A3-GREEN-7: /matters/{matterId} Parties tab creates OPPONENT, OTHER, and CLIENT inline without auto-linking', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const matter = await prisma.matter.create({
      data: {
        fileCode: `UXA-PT-${runId}`,
        title: `ملف مسودة لاختبار إضافة الأطراف ${runId}`,
        kind: 'LITIGATION',
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdMatterIds.push(matter.id);

    await signInWithTotp(page, owner);
    await page.goto(`/matters/${matter.id}`);
    await page.locator('#matter-tab-parties').click();

    const cases: Array<{
      role: 'OPPONENT' | 'OTHER' | 'CLIENT';
      buttonLabel: string;
      partyName: string;
    }> = [
      { role: 'OPPONENT', buttonLabel: 'إضافة خصم جديد', partyName: `خصم اختبار مباشر ${runId}` },
      { role: 'OTHER', buttonLabel: 'إضافة طرف جديد', partyName: `طرف آخر اختبار مباشر ${runId}` },
      { role: 'CLIENT', buttonLabel: 'إضافة موكل جديد', partyName: `موكل ملف اختبار مباشر ${runId}` },
    ];

    for (const c of cases) {
      await page.getByTestId('open-add-party-modal').click();
      await page.getByTestId('party-role-select').selectOption(c.role);
      await page.getByTestId('party-search-input').fill(c.partyName);
      await expect(page.getByTestId('party-search-empty-state')).toBeVisible();

      const btn = page.getByTestId('open-inline-create-matter-party-button');
      await expect(btn).toHaveAccessibleName(c.buttonLabel);
      await btn.click();

      const dialog = page.getByRole('dialog', { name: c.buttonLabel });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId('inline-party-name-input')).toHaveValue(c.partyName);
      await dialog.getByTestId('inline-party-submit-button').click();

      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByTestId('party-role-select')).toHaveValue(c.role);
      await expect(page.getByTestId('submit-link-party')).toBeFocused();
      await expect(page.getByTestId('inline-created-matter-party-note')).toBeVisible();

      const savedParty = await prisma.party.findFirstOrThrow({
        where: { createdById: owner.id, name: c.partyName },
      });
      createdPartyIds.push(savedParty.id);

      expect(await prisma.matterParty.count({ where: { matterId: matter.id, partyId: savedParty.id } })).toBe(0);

      await page.getByTestId('submit-link-party').click();
      await expect(page.getByTestId('detail-action-message')).toContainText('تم ربط الطرف بالملف بنجاح');
      const link = await prisma.matterParty.findFirstOrThrow({
        where: { matterId: matter.id, partyId: savedParty.id },
      });
      expect(link.role).toBe(c.role);
    }
  });

  test('A3-GREEN-8: layered Escape closes only ConfirmModal when dirty and restores parent focus on discard', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const draftName = `طرف إلغاء متدرج ${runId}`;

    await signInWithTotp(page, owner);
    await page.goto('/matters/new');
    await page.getByTestId('client-search-input').fill(draftName);
    await expect(page.getByTestId('client-search-empty-state')).toBeVisible();
    const trigger = page.getByTestId('open-inline-create-client-button');

    await trigger.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await trigger.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-phone-input').fill('01044445555');
    await page.keyboard.press('Escape');

    const confirm = page.getByTestId('confirm-modal');
    await expect(confirm).toBeVisible();
    await expect(confirm.getByTestId('confirm-modal-cancel')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('inline-party-phone-input')).toHaveValue('01044445555');

    await page.keyboard.press('Escape');
    await expect(confirm).toBeVisible();
    await expect(confirm.getByTestId('confirm-modal-cancel')).toBeFocused();
    await page.getByTestId('confirm-modal-confirm').click();
    await expect(confirm).toBeHidden();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await prisma.party.count({ where: { createdById: owner.id, name: draftName } })).toBe(0);
  });

  test('A3-GREEN-9: duplicate-check failure blocks bypass, abort+retry avoids duplicates, double-submit writes once, session expiry recovers', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    await signInWithTotp(page, owner);
    await page.goto('/matters/new');

    // 1. Duplicate-check failure must NOT bypass duplicate check (attach route AFTER search settles)
    const dupFailName = `موكل فحص تكرار فاشل ${runId}`;
    await page.getByTestId('client-search-input').fill(dupFailName);
    await expect(page.getByTestId('client-search-empty-state')).toBeVisible();
    await page.getByTestId('open-inline-create-client-button').click();
    let dialog = page.getByRole('dialog');

    let failDupOnce = true;
    await page.route('**/matters/new', async (route) => {
      if (route.request().method() === 'POST' && failDupOnce) {
        failDupOnce = false;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await dialog.getByTestId('inline-party-submit-button').click();
    await expect(dialog.getByTestId('inline-party-duplicate-check-error')).toBeVisible();
    expect(await prisma.party.count({ where: { createdById: owner.id, name: dupFailName } })).toBe(0);
    await page.unroute('**/matters/new');
    await dialog.getByTestId('inline-party-retry-duplicate-check').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await prisma.party.count({ where: { createdById: owner.id, name: dupFailName } })).toBe(1);

    // 2. Commit-then-abort on savePartyAction + frozen retry -> 1 Party & byte-identical retry payload
    await page.getByTestId('remove-selected-client-button').click();
    const retryName = `موكل إعادة محاولة فورية ${runId}`;
    await page.getByTestId('open-inline-create-client-button').click();
    dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-name-input').fill(retryName);

    let postNum = 0;
    const retrySaveBodies: Array<string | null> = [];
    await page.route('**/matters/new', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      postNum += 1;
      // POST #1 = checkPartyDuplicatesAction, POST #2/#3 = savePartyAction
      if (postNum >= 2) {
        retrySaveBodies.push(route.request().postData());
      }
      if (postNum === 2) {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await dialog.getByTestId('inline-party-submit-button').click();
    const retryBanner = dialog.getByTestId('inline-party-retry-banner');
    const technicalCopy = /مفتاح|مجمّ?دة|الخادم|idempotency/i;
    await expect(retryBanner).toBeVisible();
    await expect(retryBanner).toContainText('تعذّر تأكيد الحفظ');
    await expect(retryBanner).toContainText('إعادة المحاولة');
    await expect(retryBanner).not.toContainText(technicalCopy);
    await expect(dialog.getByTestId('inline-party-submit-button')).toHaveText('إعادة المحاولة');

    // QA-A-03: Resetting or closing a frozen uncertain request requires honest confirmation
    await dialog.getByTestId('inline-party-start-new-button').click();
    const confirmModal = page.getByTestId('confirm-modal');
    await expect(confirmModal).toBeVisible();
    await expect(confirmModal).toContainText('قد يكون الطرف مسجّلًا بالفعل');
    await expect(confirmModal).toContainText('دليل الأطراف');
    await expect(confirmModal).toContainText('تكرار');
    await expect(confirmModal).not.toContainText(technicalCopy);
    await confirmModal.getByTestId('confirm-modal-cancel').click();
    await expect(confirmModal).toBeHidden();
    await expect(dialog.getByTestId('inline-party-retry-banner')).toBeVisible();

    await dialog.getByTestId('inline-party-cancel-button').click();
    await expect(confirmModal).toBeVisible();
    await expect(confirmModal).toContainText('قد يكون الطرف مسجّلًا بالفعل');
    await expect(confirmModal).toContainText('لن تتمكن من إعادة المحاولة');
    await expect(confirmModal).toContainText('دليل الأطراف');
    await expect(confirmModal).not.toContainText(technicalCopy);
    await expect(confirmModal.getByTestId('confirm-modal-confirm')).toHaveText('إغلاق النافذة');
    await confirmModal.getByTestId('confirm-modal-cancel').click();
    await expect(confirmModal).toBeHidden();
    await expect(dialog.getByTestId('inline-party-retry-banner')).toBeVisible();

    await dialog.getByTestId('inline-party-submit-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.unroute('**/matters/new');
    expect(retrySaveBodies).toHaveLength(2);
    expect(retrySaveBodies[1]).toBe(retrySaveBodies[0]);
    const retryParty = await prisma.party.findFirstOrThrow({
      where: { createdById: owner.id, name: retryName },
    });
    createdPartyIds.push(retryParty.id);
    await assertCreatedPartyDbIntegrity(retryParty.id);

    // 3. Rapid double-submit writes exactly 1 Party (hold savePartyAction POST #2)
    await page.getByTestId('remove-selected-client-button').click();
    const dblName = `موكل نقر مزدوج ${runId}`;
    await page.getByTestId('open-inline-create-client-button').click();
    dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-name-input').fill(dblName);

    const saveDeferred: { resolve: () => void } = { resolve: () => undefined };
    const saveGate = new Promise<void>((resolve) => {
      saveDeferred.resolve = resolve;
    });
    let dblPostCount = 0;
    let sawSavePost = false;
    await page.route('**/matters/new', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      dblPostCount += 1;
      if (dblPostCount === 2) {
        sawSavePost = true;
        const response = await route.fetch();
        await saveGate;
        await route.fulfill({ response }).catch(() => undefined);
        return;
      }
      await route.continue();
    });

    const submitBtn = dialog.getByTestId('inline-party-submit-button');
    await submitBtn.click();
    await expect.poll(() => sawSavePost, { timeout: 5_000 }).toBe(true);
    await expect(submitBtn).toBeDisabled();
    await expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    await page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="inline-party-submit-button"]');
      btn?.click();
      btn?.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    saveDeferred.resolve();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.unroute('**/matters/new');
    expect(dblPostCount).toBe(2);
    expect(await prisma.party.count({ where: { createdById: owner.id, name: dblName } })).toBe(1);

    // 4. Session expiry recovery via protected-view-lock (revoke right before savePartyAction)
    await page.getByTestId('remove-selected-client-button').click();
    const reauthName = `موكل استعادة الجلسة ${runId}`;
    await page.getByTestId('open-inline-create-client-button').click();
    dialog = page.getByRole('dialog');
    await dialog.getByTestId('inline-party-name-input').fill(reauthName);

    let reauthPostNum = 0;
    const reauthSaveBodies: Array<string | null> = [];
    await page.route('**/matters/new', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      reauthPostNum += 1;
      if (reauthPostNum >= 2) {
        reauthSaveBodies.push(route.request().postData());
      }
      if (reauthPostNum === 2) {
        await revokeAllSessionsForUser(owner.id);
      }
      await route.continue();
    });
    await dialog.getByTestId('inline-party-submit-button').click();

    const viewLock = page.getByTestId('protected-view-lock');
    await expect(viewLock).toBeVisible();
    await expect(viewLock).toContainText('انتهت الجلسة');

    const reauthPage = await page.context().newPage();
    try {
      await signInWithTotp(reauthPage, owner);
    } finally {
      await reauthPage.close();
    }

    await viewLock.getByRole('button', { name: 'إعادة التحقق من الجلسة' }).click();
    await expect(viewLock).toBeHidden();

    await expect(dialog.getByTestId('inline-party-session-alert')).toBeVisible();
    await expect(dialog.getByTestId('inline-party-session-alert')).toContainText('إعادة المحاولة');
    await expect(dialog.getByTestId('inline-party-session-alert')).not.toContainText(technicalCopy);
    await dialog.getByTestId('inline-party-submit-button').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.unroute('**/matters/new');
    expect(reauthSaveBodies).toHaveLength(2);
    expect(reauthSaveBodies[1]).toBe(reauthSaveBodies[0]);
    const reauthParty = await prisma.party.findFirstOrThrow({
      where: { createdById: owner.id, name: reauthName },
    });
    createdPartyIds.push(reauthParty.id);
    await assertCreatedPartyDbIntegrity(reauthParty.id);
  });

  test('A3-GREEN-10: standalone /parties/new and /parties/[id]/edit regression works', async ({
    page,
  }) => {
    const standaloneName = `طرف مستقل للتأكد ${runId}`;
    const editedName = `طرف مستقل بعد التعديل ${runId}`;

    await signInWithTotp(page, owner);
    await page.goto('/parties/new');
    await page.getByTestId('party-name-input').fill(standaloneName);
    await page.getByTestId('submit-party-button').click();
    await expect(page).toHaveURL(/\/parties\/[a-f0-9-]+$/);
    await expect(page.locator('h1')).toContainText(standaloneName);

    await page.getByRole('link', { name: /تعديل/ }).click();
    await expect(page).toHaveURL(/\/parties\/[a-f0-9-]+\/edit$/);
    await page.getByTestId('party-name-input').fill(editedName);
    await page.getByTestId('submit-party-button').click();
    await expect(page).toHaveURL(/\/parties\/[a-f0-9-]+$/);
    await page.reload();
    await expect(page.locator('h1')).toContainText(editedName);
  });

  test('A3-GREEN-11: responsive RTL, 200% zoom, keyboard flow, and 44x44 touch targets @responsive @a11y @mobile @tablet', async ({
    page,
  }) => {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const vp = page.viewportSize() ?? { width: 1440, height: 900 };
    const name = `موكل استجابة وتكبير ${vp.width} ${runId}`;

    await signInWithTotp(page, owner);
    await page.goto('/matters/new');
    await page.getByTestId('client-search-input').fill(name);
    await expect(page.getByTestId('client-search-empty-state')).toBeVisible();

    const trigger = page.getByTestId('open-inline-create-client-button');
    await trigger.focus();
    await page.keyboard.press('Enter');

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('dir', 'rtl');
    await expect(dialog).toHaveAttribute('lang', 'ar-EG');
    await dialog.getByTestId('inline-party-phone-input').fill('٠١٠١٢٣٤٥٦٧٨');

    const smallTargets = await dialog.evaluate((root) => {
      const els = Array.from(
        root.querySelectorAll<HTMLElement>('button, input[type="text"], input[type="tel"], label:has(input[type="radio"])')
      );
      return els
        .filter((el) => el.offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent?.trim() || el.tagName, w: Math.round(r.width), h: Math.round(r.height) };
        })
        .filter((item) => item.w < 44 || item.h < 44);
    });
    expect(smallTargets).toEqual([]);

    await page.screenshot({ path: path.join(EVIDENCE_DIR, `ux-a-inline-party-${vp.width}.png`) });

    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `ux-a-inline-party-${vp.width}-zoom200.png`) });

    await dialog.getByTestId('inline-party-submit-button').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('selected-client-card')).toContainText(name);
  });

  test('A3-GREEN-12: frozen inline party draft on matter A does not leak into matter B', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const matterA = await prisma.matter.create({
      data: {
        fileCode: `UXA-ISOA-${runId}`,
        title: `ملف أ لعزل مسودة الطرف ${runId}`,
        kind: 'LITIGATION',
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const matterB = await prisma.matter.create({
      data: {
        fileCode: `UXA-ISOB-${runId}`,
        title: `ملف ب لعزل مسودة الطرف ${runId}`,
        kind: 'LITIGATION',
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdMatterIds.push(matterA.id, matterB.id);

    const frozenName = `خصم مجمد في ملف أ ${runId}`;
    const openMatterFromList = async (targetMatterId: string) => {
      const targetLink = page.locator(`a[href="/matters/${targetMatterId}"]:visible`).first();
      if (!(await targetLink.isVisible())) {
        await page.getByTestId('matters-search-input').fill(runId);
        await page.getByTestId('matters-search-submit').click();
      }
      await expect(targetLink).toBeVisible();
      await targetLink.click();
      await expect(page).toHaveURL(new RegExp(`/matters/${targetMatterId}$`));
    };

    await signInWithTotp(page, owner);
    await page.goto('/matters');
    await openMatterFromList(matterA.id);
    await page.locator('#matter-tab-parties').click();
    await page.getByTestId('open-add-party-modal').click();
    await page.getByTestId('party-role-select').selectOption('OPPONENT');
    await page.getByTestId('open-inline-create-matter-party-button').click();

    const dialogA = page.getByRole('dialog', { name: 'إضافة خصم جديد' });
    await dialogA.getByTestId('inline-party-name-input').fill(frozenName);

    let postNum = 0;
    await page.route(`**/matters/${matterA.id}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      postNum += 1;
      if (postNum === 2) {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await dialogA.getByTestId('inline-party-submit-button').click();
    await expect(dialogA.getByTestId('inline-party-retry-banner')).toBeVisible();
    await page.unroute(`**/matters/${matterA.id}`);

    // SPA browser Back preserves FormDrafts in memory while leaving matter A
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(/\/matters(\?.*)?$/);
    await openMatterFromList(matterB.id);
    await page.locator('#matter-tab-parties').click();
    await page.getByTestId('open-add-party-modal').click();
    await page.getByTestId('party-role-select').selectOption('OPPONENT');
    await page.getByTestId('open-inline-create-matter-party-button').click();

    const dialogB = page.getByRole('dialog', { name: 'إضافة خصم جديد' });
    await expect(dialogB.getByTestId('inline-party-retry-banner')).toHaveCount(0);
    await expect(dialogB.getByTestId('inline-party-name-input')).toHaveValue('');
    await expect(dialogB.getByTestId('inline-party-name-input')).toBeEnabled();

    // Return to matter A via SPA links to prove FormDrafts stayed alive in memory
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.locator('a[href="/matters"]:visible').first().click();
    await expect(page).toHaveURL(/\/matters(\?.*)?$/);
    await openMatterFromList(matterA.id);
    await page.locator('#matter-tab-parties').click();
    await page.getByTestId('open-add-party-modal').click();
    await page.getByTestId('party-role-select').selectOption('OPPONENT');
    await page.getByTestId('open-inline-create-matter-party-button').click();

    const dialogARestored = page.getByRole('dialog', { name: 'إضافة خصم جديد' });
    await expect(dialogARestored.getByTestId('inline-party-retry-banner')).toBeVisible();
    await expect(dialogARestored.getByTestId('inline-party-name-input')).toHaveValue(frozenName);
  });
});
