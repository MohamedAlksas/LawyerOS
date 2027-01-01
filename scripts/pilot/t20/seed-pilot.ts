import fs from 'node:fs';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { formatUtcDateToIsoDate, getCairoTodayDateString } from '@/lib/cairo-date';
import type { Actor } from '@/modules/identity/types';
import {
  getOfficeSettings,
  listReferenceItems,
  createReferenceItem,
  updateOfficeSettings,
} from '@/modules/settings/reference-service';
import { saveParty, searchParties } from '@/modules/parties/service';
import {
  openMatter,
  linkMatterParty,
  addProceeding,
  getMatter,
} from '@/modules/matters/matter-service';
import {
  scheduleHearing,
  recordHearingResult,
  listHearingsForProceeding,
} from '@/modules/scheduling/hearing-service';
import {
  createTask,
  completeTask,
} from '@/modules/productivity/productivity-service';
import {
  createDeadline,
  confirmDeadline,
} from '@/modules/scheduling/deadline-service';
import {
  beginUpload,
  beginVersionUpload,
  uploadAttemptBytes,
  finalizeUpload,
  listDocuments,
} from '@/modules/documents/document-service';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import {
  saveFeeAgreementDraft,
  approveFeeAgreement,
  postTransaction,
  recordMatterExpense,
  receiveClientAdvance,
  getMatterFinanceSummary,
} from '@/modules/finance/finance-service';
import { renderHtmlToPdfBuffer } from '@/modules/operations/pdf-renderer';
import {
  assertSafeT20Target,
  loadEnvFile,
  type T20PilotMode,
} from './env-guard';
import {
  assertValidCairoReferenceDate,
  buildT20DatasetPlan,
  T20_DATASET_VERSION,
  T20_EXPECTED_FINANCE_M1,
  T20_EXPECTED_FINANCE_M2,
  T20_PILOT_OWNER_EMAIL,
  type T20DatasetScope,
} from './dataset-spec';
import {
  buildSynthetic20PagePdfPure,
  buildSyntheticArabic20PagePdfHtml,
  buildSyntheticArabicSinglePagePdfHtml,
  buildSyntheticCameraPhotoJpeg,
  buildSyntheticPdfSimple,
  buildSyntheticRejectedExe,
  countPdfPages,
  writeLocalFixtureBundle,
} from './synthetic-files';

export class T20SeedDateConflictError extends Error {
  readonly code = 'UNSAFE_DATE_REUSE';
  constructor(message: string) {
    super(`[T20-SEED:UNSAFE_DATE_REUSE] ${message}`);
    this.name = 'T20SeedDateConflictError';
  }
}

export class T20SeedDateMismatchError extends Error {
  readonly code = 'DATE_VERIFICATION_MISMATCH';
  constructor(message: string) {
    super(`[T20-SEED:DATE_VERIFICATION_MISMATCH] ${message}`);
    this.name = 'T20SeedDateMismatchError';
  }
}

export interface VerifiedPersistedDates {
  allMatched: boolean;
  hearings: Record<string, { expectedDate: string; actualDate: string | null; expectedTime: string | null; actualTime: string | null; status: string }>;
  tasks: Record<string, { expectedDate: string; actualDate: string | null; expectedStatus: string; actualStatus: string }>;
  deadlines: Record<string, { expectedDate: string; actualDate: string | null; expectedStatus: string; actualStatus: string }>;
}

export interface SeedT20Options {
  expectedMode: T20PilotMode;
  actor: Actor;
  referenceDateCairo?: string;
  datasetScope?: T20DatasetScope;
  prismaOverride?: PrismaClient;
  documentsStorageRoot?: string;
  fixturesOutputDir?: string;
  manifestOutputPath?: string;
  useChromiumForPdfs?: boolean;
  repoRoot?: string;
  env?: Record<string, string | undefined>;
}

export interface SeedT20Manifest {
  datasetVersion: string;
  datasetScope: T20DatasetScope;
  mode: T20PilotMode;
  referenceDateCairo: string;
  seededAtIso: string;
  ownerEmail: string;
  databaseName: string;
  databasePort: number;
  entities: {
    courts: Record<string, string>;
    practiceAreas: Record<string, string>;
    storageLocations: Record<string, string>;
    parties: Record<string, string>;
    matters: Record<string, string>;
    matterParties: Record<string, string>;
    proceedings: Record<string, string>;
    hearings: Record<string, string>;
    tasks: Record<string, string>;
    deadlines: Record<string, string>;
    documents: Record<string, string>;
    finance: {
      m1FeeAgreementId: string;
      m1FeeChargeId: string;
      m1FeePaymentTxId: string;
      m1ReimbursableExpenseTxId: string;
      m1AdvanceReceiptTxId: string;
      m1AdvanceSpendTxId: string;
      m2FeeAgreementId: string;
      m2FeeChargeId: string;
      m2FeePaymentTxId: string;
    };
  };
  counts: {
    parties: number;
    matters: number;
    proceedings: number;
    hearings: number;
    tasks: number;
    deadlines: number;
    documents: number;
    documentVersions: number;
    pdf20PageCount: number;
    createdInThisRun: number;
    reusedInThisRun: number;
  };
  expectedFinanceM1: {
    agreedFeesPiastres: string;
    collectedFeesPiastres: string;
    outstandingFeesPiastres: string;
    outstandingExpensesPiastres: string;
    advanceReceivedPiastres: string;
    advanceSpentPiastres: string;
    remainingAdvancePiastres: string;
  };
  observedFinanceM1: {
    outstandingFeesPiastres: string;
    outstandingExpensesPiastres: string;
    remainingAdvancePiastres: string;
    matchesExpectedOracle: boolean;
  };
  verifiedDates: VerifiedPersistedDates;
  localFixtures?: Record<string, { fileName: string; path: string; bytes: number }>;
}

function deterministicKey(tag: string, refDate: string): string {
  return `t20-seed:${T20_DATASET_VERSION}:${refDate}:${tag}`.slice(0, 128);
}

/**
 * Deterministic, idempotent, non-destructive T20 synthetic pilot fixture seeder.
 * Uses real LawOffice OS module commands throughout so every domain invariant,
 * audit event, ledger line balance, allocation, receipt sequence, and document
 * finalization check is faithfully exercised.
 */
export async function seedT20PilotData(options: SeedT20Options): Promise<SeedT20Manifest> {
  const env = options.env ?? process.env;
  const verifiedTarget = assertSafeT20Target(env, {
    expectedMode: options.expectedMode,
    allowDestructive: false,
    repoRoot: options.repoRoot,
  });

  const datasetScope: T20DatasetScope = options.datasetScope ?? 'SINGLE_DATE';
  const referenceDateCairo = assertValidCairoReferenceDate(
    options.referenceDateCairo ?? getCairoTodayDateString()
  );
  const plan = buildT20DatasetPlan(referenceDateCairo, { datasetScope });
  const actor = options.actor;

  const ownsPrisma = !options.prismaOverride;
  let ownedPool: Pool | null = null;
  let prisma: PrismaClient;
  if (options.prismaOverride) {
    prisma = options.prismaOverride;
  } else {
    ownedPool = new Pool({ connectionString: env.DATABASE_URL });
    const adapter = new PrismaPg(ownedPool);
    prisma = new PrismaClient({ adapter });
  }

  // Ensure module-level getPrismaClient() points to the validated target URL.
  const effectiveProcessDbUrl =
    process.env.NODE_ENV === 'test'
      ? (process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL)
      : process.env.DATABASE_URL;
  if (effectiveProcessDbUrl !== env.DATABASE_URL) {
    throw new Error(
      'Active process database URL must match validated env.DATABASE_URL before seeding.'
    );
  }

  const storageRoot =
    options.documentsStorageRoot ?? verifiedTarget.documentsStorageRoot ?? undefined;
  const storageAdapter = storageRoot ? createLocalDocumentStorage(storageRoot) : undefined;

  let createdCount = 0;
  let reusedCount = 0;

  try {
    // 1. Office Settings (non-destructive update only if still default/unbranded)
    const currentSettings = await getOfficeSettings(actor, { prisma });
    if (currentSettings.officeName !== plan.officeName) {
      await updateOfficeSettings(
        actor,
        {
          officeName: plan.officeName,
          lawyerName: 'المحامي التجريبي — تجربة T20',
          phone: '0200000000',
          email: T20_PILOT_OWNER_EMAIL,
          address: 'عنوان تجريبي وهمي — القاهرة (بيانات تجريبية T20)',
          expectedVersion: currentSettings.version,
          idempotencyKey: deterministicKey('office-settings', referenceDateCairo),
        },
        { prisma }
      );
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    // 2. Reference Lists (Courts, Practice Areas, Paper Storage Locations)
    const courtIds: Record<string, string> = {};
    const existingCourts = await listReferenceItems('COURT', true, actor);
    for (const court of plan.courts) {
      const found = existingCourts.find((c) => c.code === court.code || c.name === court.name);
      if (found) {
        courtIds[court.key] = found.id;
        reusedCount += 1;
      } else {
        const created = await createReferenceItem(actor, {
          type: 'COURT',
          name: court.name,
          code: court.code,
          circuitTypes: court.circuitTypes,
          notes: 'بيانات تجريبية — T20',
          idempotencyKey: deterministicKey(`court:${court.key}`, referenceDateCairo),
        });
        courtIds[court.key] = created.id;
        createdCount += 1;
      }
    }

    const practiceAreaIds: Record<string, string> = {};
    const existingAreas = await listReferenceItems('PRACTICE_AREA', true, actor);
    for (const pa of plan.practiceAreas) {
      const found = existingAreas.find((p) => p.code === pa.code || p.name === pa.name);
      if (found) {
        practiceAreaIds[pa.key] = found.id;
        reusedCount += 1;
      } else {
        const created = await createReferenceItem(actor, {
          type: 'PRACTICE_AREA',
          name: pa.name,
          code: pa.code,
          notes: 'بيانات تجريبية — T20',
          idempotencyKey: deterministicKey(`pa:${pa.key}`, referenceDateCairo),
        });
        practiceAreaIds[pa.key] = created.id;
        createdCount += 1;
      }
    }

    const storageLocationIds: Record<string, string> = {};
    const existingLocations = await listReferenceItems('STORAGE_LOCATION', true, actor);
    for (const sl of plan.storageLocations) {
      const found = existingLocations.find((s) => s.code === sl.code || s.name === sl.name);
      if (found) {
        storageLocationIds[sl.key] = found.id;
        reusedCount += 1;
      } else {
        const created = await createReferenceItem(actor, {
          type: 'STORAGE_LOCATION',
          name: sl.name,
          code: sl.code,
          notes: 'مكان ملف ورقي تجريبي — T20',
          idempotencyKey: deterministicKey(`sl:${sl.key}`, referenceDateCairo),
        });
        storageLocationIds[sl.key] = created.id;
        createdCount += 1;
      }
    }

    // 3. Synthetic Parties (matched strictly by synthetic @diwan.test email so similar Arabic names never merge!)
    const partyIds: Record<string, string> = {};
    for (const p of plan.parties) {
      const existingParty = await prisma.party.findFirst({
        where: { email: p.email },
        select: { id: true },
      });
      if (existingParty) {
        partyIds[p.key] = existingParty.id;
        reusedCount += 1;
      } else {
        // Sanity check that similar-name search helper runs without merging.
        await searchParties(actor, { query: p.name, limit: 5 });
        const saved = await saveParty(
          actor,
          {
            kind: p.kind,
            name: p.name,
            email: p.email,
            primaryPhone: p.primaryPhone,
            notes: p.notes,
            idempotencyKey: deterministicKey(`party:${p.key}`, referenceDateCairo),
          },
          { prismaOverride: prisma }
        );
        partyIds[p.key] = saved.party.id;
        createdCount += 1;
      }
    }

    // 4. Five Core Active Near-Term Matters + Scoped MatterParty Links
    const matterIds: Record<string, string> = {};
    const matterPartyIds: Record<string, string> = {};
    for (const m of plan.matters) {
      const existingMatter = await prisma.matter.findFirst({
        where: { title: m.title },
        include: { parties: true },
      });
      let matterId: string;
      if (existingMatter) {
        matterId = existingMatter.id;
        reusedCount += 1;
      } else {
        const primaryClient = m.parties.find((mp) => mp.role === 'CLIENT' && mp.isPrimaryContact);
        if (!primaryClient) {
          throw new Error(`Matter ${m.key} must have a primary CLIENT.`);
        }
        const opened = await openMatter(
          actor,
          {
            title: m.title,
            kind: m.kind,
            status: 'ACTIVE',
            practiceAreaId: practiceAreaIds[m.practiceAreaKey],
            openingDate: m.openingDate,
            summary: m.summary,
            notes: `رمز الحافظة الورقية التجريبية: ${m.paperFileCode} — بيانات تجريبية T20`,
            paperLocationId: storageLocationIds[m.storageLocationKey],
            initialClientId: partyIds[primaryClient.partyKey],
            idempotencyKey: deterministicKey(`matter:${m.key}`, referenceDateCairo),
          },
          { prismaOverride: prisma }
        );
        matterId = opened.matter.id;
        createdCount += 1;
      }
      matterIds[m.key] = matterId;

      // Ensure all scoped MatterParty links exist
      const matterDto = await getMatter(matterId, actor, false, { prismaOverride: prisma });
      for (const mp of m.parties) {
        const targetPartyId = partyIds[mp.partyKey];
        const existingLink = matterDto.parties?.find(
          (l) => l.partyId === targetPartyId && l.role === mp.role
        );
        if (existingLink) {
          matterPartyIds[`${m.key}:${mp.partyKey}:${mp.role}`] = existingLink.id;
        } else {
          const linked = await linkMatterParty(
            actor,
            {
              matterId,
              partyId: targetPartyId,
              role: mp.role,
              isPrimaryContact: mp.isPrimaryContact,
              billingEnabled: mp.billingEnabled,
              notes: 'رابط طرف تجريبي — T20',
              idempotencyKey: deterministicKey(
                `mp:${m.key}:${mp.partyKey}:${mp.role}`,
                referenceDateCairo
              ),
            },
            { prismaOverride: prisma }
          );
          matterPartyIds[`${m.key}:${mp.partyKey}:${mp.role}`] = linked.id;
          createdCount += 1;
        }
      }
    }

    // 5. Proceedings (with PR1B appeal linked to PR1A first-instance)
    const proceedingIds: Record<string, string> = {};
    for (const pr of plan.proceedings) {
      const existingPr = await prisma.proceeding.findFirst({
        where: {
          matterId: matterIds[pr.matterKey],
          courtId: courtIds[pr.courtKey],
          numberText: pr.numberText,
          yearLabel: pr.yearLabel,
          instance: pr.instance,
        },
        select: { id: true },
      });
      if (existingPr) {
        proceedingIds[pr.key] = existingPr.id;
        reusedCount += 1;
      } else {
        const created = await addProceeding(
          actor,
          {
            matterId: matterIds[pr.matterKey],
            courtId: courtIds[pr.courtKey],
            instance: pr.instance,
            parentProceedingId: pr.parentKey ? proceedingIds[pr.parentKey] : null,
            registerType: pr.registerType,
            circuit: pr.circuit,
            numberText: pr.numberText,
            yearLabel: pr.yearLabel,
            status: pr.status,
            idempotencyKey: deterministicKey(`proc:${pr.key}`, referenceDateCairo),
          },
          { prismaOverride: prisma }
        );
        proceedingIds[pr.key] = created.id;
        createdCount += 1;
      }
    }

    // 6. Hearings (preserving unknown hearingTime === null & refusing mismatched dates!)
    const hearingIds: Record<string, string> = {};
    for (const h of plan.hearings) {
      const procId = proceedingIds[h.proceedingKey];
      const existingList = await listHearingsForProceeding(actor, procId);
      const existingH = existingList.find((item) => item.purpose === h.purpose);
      if (existingH) {
        if (existingH.hearingDate !== h.hearingDate) {
          throw new T20SeedDateConflictError(
            `Existing hearing ${h.key} ("${h.purpose}") is persisted on ${existingH.hearingDate}, not requested ${h.hearingDate}. Refusing to reuse or overwrite existing records. Use a fresh isolated date-specific database (preferred) or pass --dataset-scope=date.`
          );
        }
        if ((existingH.hearingTime ?? null) !== h.hearingTime) {
          throw new T20SeedDateMismatchError(
            `Existing hearing ${h.key} has hearingTime=${existingH.hearingTime ?? 'null'}, expected ${h.hearingTime ?? 'null'}.`
          );
        }
        hearingIds[h.key] = existingH.id;
        reusedCount += 1;
      } else {
        const scheduled = await scheduleHearing(
          actor,
          {
            proceedingId: procId,
            hearingDate: h.hearingDate,
            hearingTime: h.hearingTime,
            courtHall: h.courtHall,
            purpose: h.purpose,
            rollNumber: h.rollNumber,
            idempotencyKey: deterministicKey(`hearing:${h.key}`, referenceDateCairo),
          },
          { prismaOverride: prisma }
        );
        hearingIds[h.key] = scheduled.id;
        createdCount += 1;

        if (h.preRecordedResult) {
          await recordHearingResult(
            actor,
            {
              hearingId: scheduled.id,
              expectedVersion: scheduled.version,
              decisionText: h.preRecordedResult.decisionText,
              summary: h.preRecordedResult.summary,
              attendance: h.preRecordedResult.attendanceNote,
              nextDateDisposition: 'UNDETERMINED',
              idempotencyKey: deterministicKey(`hearing-result:${h.key}`, referenceDateCairo),
            },
            { now: new Date(`${referenceDateCairo}T10:00:00.000Z`) }
          );
          createdCount += 1;
        }
      }
    }

    // 7. Tasks (urgent, normal, overdue, completed, follow-up — refusing mismatched dates!)
    const taskIds: Record<string, string> = {};
    for (const t of plan.tasks) {
      const existingTask = await prisma.task.findFirst({
        where: {
          matterId: matterIds[t.matterKey],
          title: t.title,
        },
        select: { id: true, dueDate: true, status: true },
      });
      if (existingTask) {
        const persistedDueDate = formatUtcDateToIsoDate(existingTask.dueDate);
        if (persistedDueDate !== t.dueDate) {
          throw new T20SeedDateConflictError(
            `Existing task ${t.key} ("${t.title}") has dueDate=${persistedDueDate ?? 'null'}, not requested ${t.dueDate}. Refusing to reuse or move existing task. Use a fresh isolated database or pass --dataset-scope=date.`
          );
        }
        taskIds[t.key] = existingTask.id;
        reusedCount += 1;
      } else {
        const created = await createTask(actor, {
          title: t.title,
          details: t.details,
          matterId: matterIds[t.matterKey],
          proceedingId: t.proceedingKey ? proceedingIds[t.proceedingKey] : null,
          hearingId: t.hearingKey ? hearingIds[t.hearingKey] : null,
          dueDate: t.dueDate,
          priority: t.priority,
          idempotencyKey: deterministicKey(`task:${t.key}`, referenceDateCairo),
        });
        taskIds[t.key] = created.id;
        createdCount += 1;

        if (t.initialStatus === 'DONE') {
          await completeTask(actor, {
            taskId: created.id,
            expectedVersion: created.version,
            idempotencyKey: deterministicKey(`task-complete:${t.key}`, referenceDateCairo),
          });
          createdCount += 1;
        }
      }
    }

    // 8. Legal Deadlines (DL1 stays DRAFT; DL2 manually confirmed — refusing mismatched dates!)
    const deadlineIds: Record<string, string> = {};
    for (const dl of plan.deadlines) {
      const existingDl = await prisma.deadline.findFirst({
        where: {
          matterId: matterIds[dl.matterKey],
          title: dl.actionDescription,
        },
        select: { id: true, dueDate: true, status: true },
      });
      if (existingDl) {
        const persistedDueDate = formatUtcDateToIsoDate(existingDl.dueDate);
        if (persistedDueDate !== dl.dueDate) {
          throw new T20SeedDateConflictError(
            `Existing deadline ${dl.key} ("${dl.actionDescription}") has dueDate=${persistedDueDate ?? 'null'}, not requested ${dl.dueDate}. Refusing to reuse or move existing deadline. Use a fresh isolated database or pass --dataset-scope=date.`
          );
        }
        deadlineIds[dl.key] = existingDl.id;
        reusedCount += 1;
      } else {
        const created = await createDeadline(actor, {
          matterId: matterIds[dl.matterKey],
          proceedingId: proceedingIds[dl.proceedingKey],
          title: dl.actionDescription,
          dueDate: dl.dueDate,
          source: dl.source,
          basisNotes: dl.calculationNotes,
          idempotencyKey: deterministicKey(`deadline:${dl.key}`, referenceDateCairo),
        });
        deadlineIds[dl.key] = created.id;
        createdCount += 1;

        if (dl.confirmInSetup) {
          await confirmDeadline(actor, {
            deadlineId: created.id,
            expectedVersion: created.version,
            dueDate: dl.dueDate,
            source: dl.source,
            basisNotes: dl.calculationNotes,
            lawyerReviewed: true,
            confirmationAccepted: true,
            idempotencyKey: deterministicKey(`deadline-confirm:${dl.key}`, referenceDateCairo),
          });
          createdCount += 1;
        }
      }
    }

    // 9. Synthetic Documents (incl. actual 20-page PDF, camera JPEG, long mixed name, v1+v2 history)
    let pdf20Buffer: Buffer;
    let longMixedPdfBuffer: Buffer;
    let versionV1PdfBuffer: Buffer;
    let versionV2PdfBuffer: Buffer;
    let versionV3CandidateBuffer: Buffer;

    if (options.useChromiumForPdfs) {
      pdf20Buffer = await renderHtmlToPdfBuffer(
        buildSyntheticArabic20PagePdfHtml(
          'حافظة مستندات التوريدات — عقد رقم SUP-2026-410 (تجريبي)',
          'SUP-2026-410',
          20
        ),
        { footerTitle: 'T20 Synthetic 20-Page Bundle' }
      );
      longMixedPdfBuffer = await renderHtmlToPdfBuffer(
        buildSyntheticArabicSinglePagePdfHtml(
          'مستند تجريبي طويل الاسم لبوليصة BL-2026-8891-EG',
          'مستند تجريبي — نص عربي وإنجليزي مختلط',
          [
            'المرجع: BL-2026-8891-EG / أول درجة 889 / 2026',
            'الموكلان: سارة حسن مصطفى العطار وخالد حسن مصطفى العطار',
            'الخصم: شركة الرواد للنقل والتخزين التجريبية',
            'مكان الأصل الورقي: دولاب ب — رف 1 — حافظة T20-03',
          ]
        ),
        { footerTitle: 'T20 BL-2026-8891-EG' }
      );
      versionV1PdfBuffer = await renderHtmlToPdfBuffer(
        buildSyntheticArabicSinglePagePdfHtml(
          'مسودة عقد الإيجار التجريبي — الإصدار الأول (v1)',
          'ملف M2 — قيد 2305 / 2026',
          ['الإصدار الأول المحفوظ للمقارنة عند رفع إصدارات جديدة.', 'بيانات تجريبية بالكامل.']
        ),
        { footerTitle: 'T20 Lease Draft v1' }
      );
      versionV2PdfBuffer = await renderHtmlToPdfBuffer(
        buildSyntheticArabicSinglePagePdfHtml(
          'مسودة عقد الإيجار التجريبي — الإصدار الثاني (v2)',
          'ملف M2 — قيد 2305 / 2026',
          ['الإصدار الثاني المعتمد مع الاحتفاظ بالإصدار الأول دون استبداله.', 'بيانات تجريبية بالكامل.']
        ),
        { footerTitle: 'T20 Lease Draft v2' }
      );
      versionV3CandidateBuffer = await renderHtmlToPdfBuffer(
        buildSyntheticArabicSinglePagePdfHtml(
          'مسودة عقد الإيجار التجريبي — ملف تدريب الإصدار الثالث (v3)',
          'مخصص للتدريب في الجلسة الثالثة',
          ['ارفع هذا الملف كنسخة جديدة على مستند عقد الإيجار للتأكد من بقاء v1 و v2 محفوظين.']
        ),
        { footerTitle: 'T20 Lease Draft v3' }
      );
    } else {
      pdf20Buffer = buildSynthetic20PagePdfPure('T20 Synthetic 20-Page Supply Claim Bundle', 20);
      longMixedPdfBuffer = buildSyntheticPdfSimple('BL-2026-8891-EG Long Mixed Arabic-Latin Fixture');
      versionV1PdfBuffer = buildSyntheticPdfSimple('T20 Lease Draft v1 - Initial Version');
      versionV2PdfBuffer = buildSyntheticPdfSimple('T20 Lease Draft v2 - Revised Version');
      versionV3CandidateBuffer = buildSyntheticPdfSimple('T20 Lease Draft v3 - Training Upload Candidate');
    }

    const pdf20PageCount = countPdfPages(pdf20Buffer);
    if (pdf20PageCount !== 20) {
      throw new Error(`Expected synthetic 20-page PDF to contain 20 pages, got ${pdf20PageCount}.`);
    }

    const cameraJpegBuffer = buildSyntheticCameraPhotoJpeg();
    const rejectedExeBuffer = buildSyntheticRejectedExe();

    const documentIds: Record<string, string> = {};
    const docOpts = {
      prismaOverride: prisma,
      ...(storageAdapter ? { storage: storageAdapter } : {}),
      ...(storageRoot ? { storageRoot } : {}),
    };

    for (const d of plan.documents) {
      const existingDocs = await listDocuments(
        actor,
        { matterId: matterIds[d.matterKey], q: d.title, limit: 20 },
        docOpts
      );
      const existingDoc = existingDocs.documents.find((item) => item.title === d.title);
      if (existingDoc) {
        documentIds[d.key] = existingDoc.id;
        reusedCount += 1;
        continue;
      }

      const buf =
        d.key === 'D1'
          ? pdf20Buffer
          : d.key === 'D2'
            ? cameraJpegBuffer
            : d.key === 'D3'
              ? longMixedPdfBuffer
              : versionV1PdfBuffer;

      const attempt = await beginUpload(
        actor,
        {
          matterId: matterIds[d.matterKey],
          proceedingId: proceedingIds[d.proceedingKey],
          title: d.title,
          documentType: d.type,
          documentDate: referenceDateCairo,
          description: d.description,
          tags: ['T20', 'بيانات-تجريبية'],
          originalLocation: d.originalLocation,
          originalPresent: d.originalPresent,
          sensitivity: 'CONFIDENTIAL',
          originalFilename: d.fileName,
          declaredMime: d.mimeType,
          expectedSizeBytes: buf.byteLength,
          idempotencyKey: deterministicKey(`doc-begin:${d.key}`, referenceDateCairo),
        },
        docOpts
      );
      await uploadAttemptBytes(actor, attempt.id, buf, docOpts);
      const finalized = await finalizeUpload(
        actor,
        {
          attemptId: attempt.id,
          confirmDuplicate: true,
          idempotencyKey: deterministicKey(`doc-final:${d.key}`, referenceDateCairo),
        },
        docOpts
      );
      documentIds[d.key] = finalized.id;
      createdCount += 1;

      if (d.hasSecondVersion) {
        const v2Attempt = await beginVersionUpload(
          actor,
          {
            documentId: finalized.id,
            expectedDocumentVersion: finalized.version,
            originalFilename: 'T20-عقد-إيجار-تجريبي-v2.pdf',
            declaredMime: 'application/pdf',
            expectedSizeBytes: versionV2PdfBuffer.byteLength,
            idempotencyKey: deterministicKey(`doc-v2-begin:${d.key}`, referenceDateCairo),
          },
          docOpts
        );
        await uploadAttemptBytes(actor, v2Attempt.id, versionV2PdfBuffer, docOpts);
        await finalizeUpload(
          actor,
          {
            attemptId: v2Attempt.id,
            confirmDuplicate: true,
            idempotencyKey: deterministicKey(`doc-v2-final:${d.key}`, referenceDateCairo),
          },
          docOpts
        );
        createdCount += 1;
      }
    }

    let localFixtures: Record<string, { fileName: string; path: string; bytes: number }> | undefined;
    if (options.fixturesOutputDir) {
      localFixtures = writeLocalFixtureBundle(options.fixturesOutputDir, {
        pdf20Pages: pdf20Buffer,
        cameraJpeg: cameraJpegBuffer,
        longMixedPdf: longMixedPdfBuffer,
        versionCandidatePdf: versionV3CandidateBuffer,
        rejectedExe: rejectedExeBuffer,
      });
    }

    // 10. Financial Scenarios (M1 canonical showcase + M2 reversal exercise)
    const finOpts = { prismaOverride: prisma };
    const m1P1LinkId = matterPartyIds['M1:P1:CLIENT'];
    const m2P1LinkId = matterPartyIds['M2:P1:CLIENT'];
    const p1PartyId = partyIds['P1'];

    // M1 Fee Agreement (10,000.00 EGP = 1,000,000 piastres)
    const m1AgreementDesc = plan.financeReferences.m1AgreementDesc;
    let m1Agreement = await prisma.feeAgreement.findFirst({
      where: { matterId: matterIds['M1'], description: m1AgreementDesc },
      include: { charges: true },
    });
    if (!m1Agreement) {
      const draft = await saveFeeAgreementDraft(
        actor,
        {
          matterId: matterIds['M1'],
          clientMatterPartyId: m1P1LinkId,
          description: m1AgreementDesc,
          totalAmountPiastres: T20_EXPECTED_FINANCE_M1.agreedFeesPiastres.toString(),
          agreementDate: referenceDateCairo,
          chargingMethod: 'FIXED',
          notes: 'بيانات مالية تجريبية — T20',
          idempotencyKey: deterministicKey('fin-m1-agreement-draft', referenceDateCairo),
        },
        finOpts
      );
      await approveFeeAgreement(
        actor,
        {
          feeAgreementId: draft.id,
          expectedVersion: draft.version,
          transactionDate: referenceDateCairo,
          idempotencyKey: deterministicKey('fin-m1-agreement-approve', referenceDateCairo),
        },
        finOpts
      );
      m1Agreement = await prisma.feeAgreement.findFirstOrThrow({
        where: { id: draft.id },
        include: { charges: true },
      });
      createdCount += 1;
    } else {
      reusedCount += 1;
    }
    const m1FeeCharge = m1Agreement.charges[0];
    if (!m1FeeCharge) {
      throw new Error('Expected approved M1 fee agreement to have a posted fee charge.');
    }

    // M1 Partial Fee Payment (4,000.00 EGP = 400,000 piastres)
    const m1PayRef = plan.financeReferences.m1PayRef;
    let m1PayTx = await prisma.moneyTransaction.findFirst({
      where: { reference: m1PayRef, kind: 'FEE_PAYMENT' },
      select: { id: true },
    });
    if (!m1PayTx) {
      const posted = await postTransaction(
        actor,
        {
          kind: 'FEE_PAYMENT',
          matterId: matterIds['M1'],
          clientMatterPartyId: m1P1LinkId,
          payerPartyId: p1PartyId,
          transactionDate: referenceDateCairo,
          paymentMethod: 'BANK_TRANSFER',
          totalAmountPiastres: T20_EXPECTED_FINANCE_M1.feePaymentPiastres.toString(),
          reference: m1PayRef,
          description: 'دفعة جزئية تجريبية من أتعاب ملف التوريدات M1',
          allocations: [
            {
              feeChargeId: m1FeeCharge.id,
              amountPiastres: T20_EXPECTED_FINANCE_M1.feePaymentPiastres.toString(),
            },
          ],
          idempotencyKey: deterministicKey('fin-m1-fee-payment', referenceDateCairo),
        },
        finOpts
      );
      m1PayTx = { id: posted.transaction.id };
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    // M1 Reimbursable Office Expense (750.00 EGP = 75,000 piastres)
    const m1ExpRef = plan.financeReferences.m1ExpRef;
    let m1ExpTx = await prisma.moneyTransaction.findFirst({
      where: { reference: m1ExpRef, kind: 'REIMBURSABLE_EXPENSE' },
      select: { id: true },
    });
    if (!m1ExpTx) {
      const posted = await recordMatterExpense(
        actor,
        {
          kind: 'REIMBURSABLE_EXPENSE',
          matterId: matterIds['M1'],
          clientMatterPartyId: m1P1LinkId,
          proceedingId: proceedingIds['PR1A'],
          expenseDate: referenceDateCairo,
          paymentMethod: 'CASH',
          category: 'COURT_FEES',
          description: 'رسوم قضائية ومستخرجات مدفوعة من المكتب وقابلة للاسترداد (تجريبي M1)',
          totalAmountPiastres: T20_EXPECTED_FINANCE_M1.reimbursableExpensePiastres.toString(),
          fundingMode: 'LAWYER',
          reimbursable: true,
          reference: m1ExpRef,
          idempotencyKey: deterministicKey('fin-m1-reimb-expense', referenceDateCairo),
        },
        finOpts
      );
      m1ExpTx = { id: posted.transaction.id };
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    // M1 Client Advance Received (2,000.00 EGP = 200,000 piastres)
    const m1AdvRef = plan.financeReferences.m1AdvRef;
    let m1AdvTx = await prisma.moneyTransaction.findFirst({
      where: { reference: m1AdvRef, kind: 'ADVANCE_RECEIPT' },
      select: { id: true },
    });
    if (!m1AdvTx) {
      const posted = await receiveClientAdvance(
        actor,
        {
          kind: 'ADVANCE_RECEIPT',
          matterId: matterIds['M1'],
          clientMatterPartyId: m1P1LinkId,
          payerPartyId: p1PartyId,
          transactionDate: referenceDateCairo,
          paymentMethod: 'INSTAPAY',
          totalAmountPiastres: T20_EXPECTED_FINANCE_M1.clientAdvanceReceivedPiastres.toString(),
          reference: m1AdvRef,
          description: 'أموال موكل للصرف على مصاريف ملف التوريدات (عهدة تجريبية M1)',
          idempotencyKey: deterministicKey('fin-m1-advance-receipt', referenceDateCairo),
        },
        finOpts
      );
      m1AdvTx = { id: posted.transaction.id };
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    // M1 Spend from Client Advance (500.00 EGP = 50,000 piastres)
    const m1AdvSpendRef = plan.financeReferences.m1AdvSpendRef;
    let m1AdvSpendTx = await prisma.moneyTransaction.findFirst({
      where: { reference: m1AdvSpendRef, kind: 'ADVANCE_SPEND' },
      select: { id: true },
    });
    if (!m1AdvSpendTx) {
      const posted = await recordMatterExpense(
        actor,
        {
          kind: 'ADVANCE_SPEND',
          matterId: matterIds['M1'],
          clientMatterPartyId: m1P1LinkId,
          proceedingId: proceedingIds['PR1A'],
          expenseDate: referenceDateCairo,
          paymentMethod: 'CASH',
          category: 'PHOTOCOPY_PRINTING',
          description: 'تصوير وطباعة حافظة المستندات من عهدة الموكل (تجريبي M1)',
          totalAmountPiastres: T20_EXPECTED_FINANCE_M1.clientAdvanceSpentPiastres.toString(),
          reference: m1AdvSpendRef,
          idempotencyKey: deterministicKey('fin-m1-advance-spend', referenceDateCairo),
        },
        finOpts
      );
      m1AdvSpendTx = { id: posted.transaction.id };
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    // M2 Fee Agreement (5,000.00 EGP) + Fee Payment (1,000.00 EGP) earmarked for reversal drill
    const m2AgreementDesc = plan.financeReferences.m2AgreementDesc;
    let m2Agreement = await prisma.feeAgreement.findFirst({
      where: { matterId: matterIds['M2'], description: m2AgreementDesc },
      include: { charges: true },
    });
    if (!m2Agreement) {
      const draft = await saveFeeAgreementDraft(
        actor,
        {
          matterId: matterIds['M2'],
          clientMatterPartyId: m2P1LinkId,
          description: m2AgreementDesc,
          totalAmountPiastres: T20_EXPECTED_FINANCE_M2.agreedFeesPiastres.toString(),
          agreementDate: referenceDateCairo,
          chargingMethod: 'FIXED',
          notes: 'اتفاق تجريبي — ملف M2',
          idempotencyKey: deterministicKey('fin-m2-agreement-draft', referenceDateCairo),
        },
        finOpts
      );
      await approveFeeAgreement(
        actor,
        {
          feeAgreementId: draft.id,
          expectedVersion: draft.version,
          transactionDate: referenceDateCairo,
          idempotencyKey: deterministicKey('fin-m2-agreement-approve', referenceDateCairo),
        },
        finOpts
      );
      m2Agreement = await prisma.feeAgreement.findFirstOrThrow({
        where: { id: draft.id },
        include: { charges: true },
      });
      createdCount += 1;
    } else {
      reusedCount += 1;
    }
    const m2FeeCharge = m2Agreement.charges[0];
    if (!m2FeeCharge) {
      throw new Error('Expected approved M2 fee agreement to have a posted fee charge.');
    }

    const m2PayRef = plan.financeReferences.m2PayRef;
    let m2PayTx = await prisma.moneyTransaction.findFirst({
      where: { reference: m2PayRef, kind: 'FEE_PAYMENT' },
      select: { id: true },
    });
    if (!m2PayTx) {
      const posted = await postTransaction(
        actor,
        {
          kind: 'FEE_PAYMENT',
          matterId: matterIds['M2'],
          clientMatterPartyId: m2P1LinkId,
          payerPartyId: p1PartyId,
          transactionDate: referenceDateCairo,
          paymentMethod: 'CASH',
          totalAmountPiastres: T20_EXPECTED_FINANCE_M2.feePaymentPiastres.toString(),
          reference: m2PayRef,
          description: 'دفعة تجريبية مخصصة لتمرين عكس القيد المالي مع ذكر السبب (M2)',
          allocations: [
            {
              feeChargeId: m2FeeCharge.id,
              amountPiastres: T20_EXPECTED_FINANCE_M2.feePaymentPiastres.toString(),
            },
          ],
          idempotencyKey: deterministicKey('fin-m2-fee-payment', referenceDateCairo),
        },
        finOpts
      );
      m2PayTx = { id: posted.transaction.id };
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    // Independently verify M1 balances against the oracle via getMatterFinanceSummary
    const m1Summary = await getMatterFinanceSummary(actor, matterIds['M1'], finOpts);
    const observedFeesDue = BigInt(m1Summary.feesDuePiastres);
    const observedExpensesDue = BigInt(m1Summary.expensesDuePiastres);
    const observedAdvance = BigInt(m1Summary.advanceAvailablePiastres);

    const matchesExpectedOracle =
      observedFeesDue === T20_EXPECTED_FINANCE_M1.outstandingFeesPiastres &&
      observedExpensesDue === T20_EXPECTED_FINANCE_M1.outstandingExpensesPiastres &&
      observedAdvance === T20_EXPECTED_FINANCE_M1.remainingAdvancePiastres;

    if (!matchesExpectedOracle) {
      throw new Error(
        `M1 observed balances do not match T20 oracle: feesDue=${observedFeesDue} (exp ${T20_EXPECTED_FINANCE_M1.outstandingFeesPiastres}), expensesDue=${observedExpensesDue} (exp ${T20_EXPECTED_FINANCE_M1.outstandingExpensesPiastres}), advance=${observedAdvance} (exp ${T20_EXPECTED_FINANCE_M1.remainingAdvancePiastres})`
      );
    }

    const totalDocVersions = await prisma.documentVersion.count({
      where: { documentId: { in: Object.values(documentIds) } },
    });

    // Read back actual persisted dates for ALL hearings, tasks, and deadlines and compare with plan.
    const verifiedDates: VerifiedPersistedDates = {
      allMatched: true,
      hearings: {},
      tasks: {},
      deadlines: {},
    };
    const dateMismatches: string[] = [];

    for (const h of plan.hearings) {
      const row = await prisma.hearing.findUniqueOrThrow({
        where: { id: hearingIds[h.key] },
        select: { hearingDate: true, hearingTime: true, status: true },
      });
      const actualDate = formatUtcDateToIsoDate(row.hearingDate);
      const actualTime = row.hearingTime ?? null;
      verifiedDates.hearings[h.key] = {
        expectedDate: h.hearingDate,
        actualDate,
        expectedTime: h.hearingTime,
        actualTime,
        status: row.status,
      };
      if (actualDate !== h.hearingDate || actualTime !== h.hearingTime) {
        verifiedDates.allMatched = false;
        dateMismatches.push(
          `Hearing ${h.key}: expected (${h.hearingDate}, ${h.hearingTime ?? 'null'}) got (${actualDate ?? 'null'}, ${actualTime ?? 'null'})`
        );
      }
    }

    for (const t of plan.tasks) {
      const row = await prisma.task.findUniqueOrThrow({
        where: { id: taskIds[t.key] },
        select: { dueDate: true, status: true },
      });
      const actualDate = formatUtcDateToIsoDate(row.dueDate);
      verifiedDates.tasks[t.key] = {
        expectedDate: t.dueDate,
        actualDate,
        expectedStatus: t.initialStatus,
        actualStatus: row.status,
      };
      if (actualDate !== t.dueDate) {
        verifiedDates.allMatched = false;
        dateMismatches.push(`Task ${t.key}: expected ${t.dueDate} got ${actualDate ?? 'null'}`);
      }
    }

    for (const dl of plan.deadlines) {
      const row = await prisma.deadline.findUniqueOrThrow({
        where: { id: deadlineIds[dl.key] },
        select: { dueDate: true, status: true },
      });
      const actualDate = formatUtcDateToIsoDate(row.dueDate);
      const expectedStatus = dl.confirmInSetup ? 'CONFIRMED' : 'DRAFT';
      verifiedDates.deadlines[dl.key] = {
        expectedDate: dl.dueDate,
        actualDate,
        expectedStatus,
        actualStatus: row.status,
      };
      if (actualDate !== dl.dueDate) {
        verifiedDates.allMatched = false;
        dateMismatches.push(`Deadline ${dl.key}: expected ${dl.dueDate} got ${actualDate ?? 'null'}`);
      }
    }

    if (dateMismatches.length > 0) {
      throw new T20SeedDateMismatchError(
        `Persisted date readback failed: ${dateMismatches.join('; ')}`
      );
    }

    const manifest: SeedT20Manifest = {
      datasetVersion: T20_DATASET_VERSION,
      datasetScope,
      mode: options.expectedMode,
      referenceDateCairo,
      seededAtIso: new Date().toISOString(),
      ownerEmail: actor.email,
      databaseName: verifiedTarget.databaseName,
      databasePort: verifiedTarget.databasePort,
      entities: {
        courts: courtIds,
        practiceAreas: practiceAreaIds,
        storageLocations: storageLocationIds,
        parties: partyIds,
        matters: matterIds,
        matterParties: matterPartyIds,
        proceedings: proceedingIds,
        hearings: hearingIds,
        tasks: taskIds,
        deadlines: deadlineIds,
        documents: documentIds,
        finance: {
          m1FeeAgreementId: m1Agreement.id,
          m1FeeChargeId: m1FeeCharge.id,
          m1FeePaymentTxId: m1PayTx.id,
          m1ReimbursableExpenseTxId: m1ExpTx.id,
          m1AdvanceReceiptTxId: m1AdvTx.id,
          m1AdvanceSpendTxId: m1AdvSpendTx.id,
          m2FeeAgreementId: m2Agreement.id,
          m2FeeChargeId: m2FeeCharge.id,
          m2FeePaymentTxId: m2PayTx.id,
        },
      },
      counts: {
        parties: Object.keys(partyIds).length,
        matters: Object.keys(matterIds).length,
        proceedings: Object.keys(proceedingIds).length,
        hearings: Object.keys(hearingIds).length,
        tasks: Object.keys(taskIds).length,
        deadlines: Object.keys(deadlineIds).length,
        documents: Object.keys(documentIds).length,
        documentVersions: totalDocVersions,
        pdf20PageCount,
        createdInThisRun: createdCount,
        reusedInThisRun: reusedCount,
      },
      expectedFinanceM1: {
        agreedFeesPiastres: T20_EXPECTED_FINANCE_M1.agreedFeesPiastres.toString(),
        collectedFeesPiastres: T20_EXPECTED_FINANCE_M1.feePaymentPiastres.toString(),
        outstandingFeesPiastres: T20_EXPECTED_FINANCE_M1.outstandingFeesPiastres.toString(),
        outstandingExpensesPiastres: T20_EXPECTED_FINANCE_M1.outstandingExpensesPiastres.toString(),
        advanceReceivedPiastres: T20_EXPECTED_FINANCE_M1.clientAdvanceReceivedPiastres.toString(),
        advanceSpentPiastres: T20_EXPECTED_FINANCE_M1.clientAdvanceSpentPiastres.toString(),
        remainingAdvancePiastres: T20_EXPECTED_FINANCE_M1.remainingAdvancePiastres.toString(),
      },
      observedFinanceM1: {
        outstandingFeesPiastres: observedFeesDue.toString(),
        outstandingExpensesPiastres: observedExpensesDue.toString(),
        remainingAdvancePiastres: observedAdvance.toString(),
        matchesExpectedOracle,
      },
      verifiedDates,
      localFixtures,
    };

    if (options.manifestOutputPath) {
      fs.mkdirSync(path.dirname(options.manifestOutputPath), { recursive: true });
      fs.writeFileSync(options.manifestOutputPath, JSON.stringify(manifest, null, 2), 'utf8');
    }

    return manifest;
  } finally {
    if (ownsPrisma) {
      await prisma.$disconnect();
    }
    if (ownedPool) {
      await ownedPool.end();
    }
  }
}

async function runCli() {
  const args = process.argv.slice(2);
  const envFileIdx = args.indexOf('--env-file');
  const envFile = envFileIdx >= 0 ? args[envFileIdx + 1] : undefined;
  const manifestIdx = args.indexOf('--manifest');
  const manifestPath =
    manifestIdx >= 0
      ? args[manifestIdx + 1]
      : 'D:\\LawOffice-T20-Runtime\\manifest\\t20-pilot-manifest.json';
  const fixturesIdx = args.indexOf('--fixtures-dir');
  const fixturesDir =
    fixturesIdx >= 0 ? args[fixturesIdx + 1] : 'D:\\LawOffice-T20-Runtime\\fixtures';
  const refDateIdx = args.indexOf('--reference-date');
  const refDate = refDateIdx >= 0 ? args[refDateIdx + 1] : undefined;
  const scopeIdx = args.indexOf('--dataset-scope');
  const scopeRaw = scopeIdx >= 0 ? args[scopeIdx + 1]?.trim().toLowerCase() : 'single';
  let datasetScope: T20DatasetScope = 'SINGLE_DATE';
  if (scopeRaw === 'date' || scopeRaw === 'date-isolated' || scopeRaw === 'date_isolated') {
    datasetScope = 'DATE_ISOLATED';
  } else if (scopeRaw && scopeRaw !== 'single' && scopeRaw !== 'single_date') {
    throw new Error(
      `Invalid --dataset-scope value "${scopeRaw}". Expected "single" or "date".`
    );
  }
  const useChromium = args.includes('--chromium-pdfs');

  if (envFile) {
    loadEnvFile(envFile, { override: true });
  }

  const expectedMode: T20PilotMode =
    process.env.LAWOFFICE_T20_PILOT_MODE === 'PILOT_DISPOSABLE_VERIFY'
      ? 'PILOT_DISPOSABLE_VERIFY'
      : 'PILOT_PERSISTENT';

  assertSafeT20Target(process.env, { expectedMode, allowDestructive: false, repoRoot: process.cwd() });

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const owner = await prisma.user.findUnique({
      where: { email: T20_PILOT_OWNER_EMAIL },
      select: { id: true, email: true, name: true, role: true },
    });
    if (!owner) {
      throw new Error(
        `Synthetic pilot owner (${T20_PILOT_OWNER_EMAIL}) not found. Run setup-pilot-account.ts first.`
      );
    }

    const actor: Actor = {
      id: owner.id,
      email: owner.email,
      name: owner.name,
      role: 'OWNER',
      sessionId: 't20-seed-script-session',
      twoFactorVerified: true,
    };

    const manifest = await seedT20PilotData({
      expectedMode,
      actor,
      referenceDateCairo: refDate,
      datasetScope,
      prismaOverride: prisma,
      documentsStorageRoot: process.env.DOCUMENTS_STORAGE_ROOT,
      fixturesOutputDir: fixturesDir,
      manifestOutputPath: manifestPath,
      useChromiumForPdfs: useChromium,
      repoRoot: process.cwd(),
      env: process.env,
    });

    console.log(
      JSON.stringify(
        {
          ok: true,
          datasetVersion: manifest.datasetVersion,
          datasetScope: manifest.datasetScope,
          mode: manifest.mode,
          referenceDateCairo: manifest.referenceDateCairo,
          databaseName: manifest.databaseName,
          databasePort: manifest.databasePort,
          counts: manifest.counts,
          observedFinanceM1: manifest.observedFinanceM1,
          verifiedDatesAllMatched: manifest.verifiedDates.allMatched,
          manifestPath,
        },
        null,
        2
      )
    );
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isDirectEntry) {
  runCli()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[T20-SEED-ERROR]', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
