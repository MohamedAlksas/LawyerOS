import { addCairoDays, validateStrictCalendarDate } from '@/lib/cairo-date';

export const T20_DATASET_VERSION = 't20-phase-a-v1';
export const T20_PILOT_OWNER_EMAIL = 'pilot.t20@diwan.test';
export const T20_PILOT_OWNER_NAME = 'المحامي التجريبي — تجربة T20';
export const T20_OFFICE_NAME = 'مكتب التجربة القانوني — بيانات تجريبية (T20)';

export type T20DatasetScope = 'SINGLE_DATE' | 'DATE_ISOLATED';

export class T20InvalidReferenceDateError extends Error {
  readonly code = 'INVALID_REFERENCE_DATE';
  constructor(value: string) {
    super(
      `[T20-DATE:INVALID_REFERENCE_DATE] Invalid Africa/Cairo reference date "${value}". Expected a real Gregorian YYYY-MM-DD calendar date.`
    );
    this.name = 'T20InvalidReferenceDateError';
  }
}

export function assertValidCairoReferenceDate(isoDate: string): string {
  const trimmed = typeof isoDate === 'string' ? isoDate.trim() : '';
  if (!validateStrictCalendarDate(trimmed)) {
    throw new T20InvalidReferenceDateError(String(isoDate));
  }
  return trimmed;
}

/**
 * Adds whole calendar days to a strictly validated YYYY-MM-DD date string without timezone shifts.
 */
export function addCalendarDays(isoDate: string, days: number): string {
  const valid = assertValidCairoReferenceDate(isoDate);
  return addCairoDays(valid, days);
}

export interface T20ExpectedFinance {
  matterKey: 'M1' | 'M2';
  agreedFeesPiastres: bigint;
  feePaymentPiastres: bigint;
  outstandingFeesPiastres: bigint;
  reimbursableExpensePiastres: bigint;
  outstandingExpensesPiastres: bigint;
  clientAdvanceReceivedPiastres: bigint;
  clientAdvanceSpentPiastres: bigint;
  remainingAdvancePiastres: bigint;
}

/**
 * Independent expected-results oracle for the canonical T20 synthetic financial scenarios.
 * All values in EGP piastres (1 EGP = 100 piastres).
 *
 * M1 showcase (P1):
 * - Agreed fees:                10,000.00 EGP = 1,000,000 piastres
 * - Partial fee payment:         4,000.00 EGP =   400,000 piastres
 * - Expected outstanding fees:   6,000.00 EGP =   600,000 piastres
 * - Reimbursable office expense:   750.00 EGP =    75,000 piastres
 * - Expected expenses due:         750.00 EGP =    75,000 piastres
 * - Client advance received:     2,000.00 EGP =   200,000 piastres
 * - Spending from advance:         500.00 EGP =    50,000 piastres
 * - Expected remaining advance:  1,500.00 EGP =   150,000 piastres
 *
 * Note: Spending from advance (500 EGP) is NEVER counted again as a reimbursable expense.
 *
 * M2 reversal exercise (P1):
 * - Agreed fees:                 5,000.00 EGP =   500,000 piastres
 * - Allocated fee payment:       1,000.00 EGP =   100,000 piastres (earmarked for reversal drill)
 * - Expected outstanding fees:   4,000.00 EGP =   400,000 piastres (5,000.00 after reversal)
 */
export const T20_EXPECTED_FINANCE_M1: T20ExpectedFinance = Object.freeze({
  matterKey: 'M1',
  agreedFeesPiastres: 1_000_000n,
  feePaymentPiastres: 400_000n,
  outstandingFeesPiastres: 600_000n,
  reimbursableExpensePiastres: 75_000n,
  outstandingExpensesPiastres: 75_000n,
  clientAdvanceReceivedPiastres: 200_000n,
  clientAdvanceSpentPiastres: 50_000n,
  remainingAdvancePiastres: 150_000n,
});

export const T20_EXPECTED_FINANCE_M2: T20ExpectedFinance = Object.freeze({
  matterKey: 'M2',
  agreedFeesPiastres: 500_000n,
  feePaymentPiastres: 100_000n,
  outstandingFeesPiastres: 400_000n,
  reimbursableExpensePiastres: 0n,
  outstandingExpensesPiastres: 0n,
  clientAdvanceReceivedPiastres: 0n,
  clientAdvanceSpentPiastres: 0n,
  remainingAdvancePiastres: 0n,
});

export interface T20DatasetPlan {
  datasetVersion: string;
  datasetScope: T20DatasetScope;
  referenceDateCairo: string;
  financeReferences: {
    m1AgreementDesc: string;
    m1PayRef: string;
    m1ExpRef: string;
    m1AdvRef: string;
    m1AdvSpendRef: string;
    m2AgreementDesc: string;
    m2PayRef: string;
  };
  officeName: string;
  courts: Array<{ key: 'C1' | 'C2' | 'C3'; name: string; code: string; circuitTypes: string[] }>;
  practiceAreas: Array<{ key: 'PA1' | 'PA2' | 'PA3' | 'PA4'; name: string; code: string }>;
  storageLocations: Array<{
    key: 'SL1' | 'SL2' | 'SL3' | 'SL4' | 'SL5';
    name: string;
    code: string;
  }>;
  parties: Array<{
    key: 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P7' | 'P8' | 'P9' | 'P10';
    kind: 'PERSON' | 'ORGANIZATION';
    name: string;
    email: string;
    primaryPhone: string;
    notes: string;
  }>;
  matters: Array<{
    key: 'M1' | 'M2' | 'M3' | 'M4' | 'M5';
    title: string;
    kind: 'LITIGATION' | 'CONSULTATION' | 'CONTRACT' | 'OTHER';
    practiceAreaKey: 'PA1' | 'PA2' | 'PA3' | 'PA4';
    storageLocationKey: 'SL1' | 'SL2' | 'SL3' | 'SL4' | 'SL5';
    paperFileCode: string;
    openingDate: string;
    summary: string;
    parties: Array<{
      partyKey: 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P7' | 'P8' | 'P9' | 'P10';
      role: 'CLIENT' | 'OPPONENT' | 'OTHER';
      isPrimaryContact: boolean;
      billingEnabled: boolean;
    }>;
  }>;
  proceedings: Array<{
    key: 'PR1A' | 'PR1B' | 'PR2A' | 'PR3A' | 'PR4A' | 'PR5A';
    matterKey: 'M1' | 'M2' | 'M3' | 'M4' | 'M5';
    courtKey: 'C1' | 'C2' | 'C3';
    instance: 'FIRST_INSTANCE' | 'APPEAL';
    parentKey: 'PR1A' | null;
    registerType: string;
    numberText: string;
    yearLabel: string;
    circuit: string;
    status: 'ACTIVE';
  }>;
  hearings: Array<{
    key: 'H1' | 'H2' | 'H3' | 'H4' | 'H5' | 'H6' | 'H7';
    proceedingKey: 'PR1A' | 'PR1B' | 'PR2A' | 'PR3A' | 'PR4A' | 'PR5A';
    hearingDate: string;
    hearingTime: string | null;
    courtHall: string;
    purpose: string;
    rollNumber: string;
    scenarioTag: string;
    preRecordedResult?: {
      decisionText: string;
      summary: string;
      attendanceNote: string;
    };
  }>;
  tasks: Array<{
    key: 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
    matterKey: 'M1' | 'M2' | 'M3' | 'M4' | 'M5';
    proceedingKey: 'PR1A' | 'PR1B' | 'PR2A' | 'PR3A' | 'PR4A' | 'PR5A' | null;
    hearingKey: 'H1' | 'H4' | null;
    title: string;
    details: string;
    dueDate: string;
    priority: 'URGENT' | 'NORMAL' | 'HIGH' | 'LOW';
    initialStatus: 'OPEN' | 'DONE';
  }>;
  deadlines: Array<{
    key: 'DL1' | 'DL2';
    matterKey: 'M1' | 'M3';
    proceedingKey: 'PR1A' | 'PR3A';
    actionDescription: string;
    dueDate: string;
    source: string;
    calculationNotes: string;
    confirmInSetup: boolean;
  }>;
  documents: Array<{
    key: 'D1' | 'D2' | 'D3' | 'D4';
    matterKey: 'M1' | 'M2' | 'M3';
    proceedingKey: 'PR1A' | 'PR2A' | 'PR3A';
    title: string;
    type: 'PLEADING' | 'MEMORANDUM' | 'EVIDENCE' | 'CORRESPONDENCE';
    fileName: string;
    mimeType: 'application/pdf' | 'image/jpeg';
    originalPresent: 'YES' | 'NO' | 'UNKNOWN';
    originalLocation: string;
    description: string;
    hasSecondVersion: boolean;
  }>;
}

export interface BuildT20DatasetPlanOptions {
  datasetScope?: T20DatasetScope;
}

export function buildT20DatasetPlan(
  rawReferenceDateCairo: string,
  options: BuildT20DatasetPlanOptions = {}
): T20DatasetPlan {
  const referenceDateCairo = assertValidCairoReferenceDate(rawReferenceDateCairo);
  const datasetScope: T20DatasetScope = options.datasetScope ?? 'SINGLE_DATE';
  const dateCompact = referenceDateCairo.replace(/-/g, '');
  const isDateIsolated = datasetScope === 'DATE_ISOLATED';
  const emailSuffix = isDateIsolated ? `.${dateCompact}` : '';
  const textTag = isDateIsolated ? ` [${referenceDateCairo}]` : '';
  const refPrefix = isDateIsolated ? `T20-${dateCompact}` : 'T20';

  return {
    datasetVersion: T20_DATASET_VERSION,
    datasetScope,
    referenceDateCairo,
    financeReferences: {
      m1AgreementDesc: `اتفاق أتعاب تجريبي — ملف مطالبة التوريدات M1 (T20)${textTag}`,
      m1PayRef: `${refPrefix}-M1-FEE-PAY-01`,
      m1ExpRef: `${refPrefix}-M1-EXP-REIMB-01`,
      m1AdvRef: `${refPrefix}-M1-ADV-REC-01`,
      m1AdvSpendRef: `${refPrefix}-M1-ADV-SPEND-01`,
      m2AgreementDesc: `اتفاق أتعاب تجريبي — ملف فسخ الإيجار M2 (مخصص لتمرين العكس)${textTag}`,
      m2PayRef: `${refPrefix}-M2-FEE-REV-DRILL`,
    },
    officeName: T20_OFFICE_NAME,
    courts: [
      {
        key: 'C1',
        name: 'محكمة شمال القاهرة الابتدائية',
        code: 'T20-NC-PRIM',
        circuitTypes: ['مدني كلي', 'تجاري', 'صحة توقيع'],
      },
      {
        key: 'C2',
        name: 'محكمة استئناف القاهرة',
        code: 'T20-CAI-APP',
        circuitTypes: ['استئناف مدني', 'استئناف تجاري'],
      },
      {
        key: 'C3',
        name: 'محكمة جنوب الجيزة الابتدائية',
        code: 'T20-SG-PRIM',
        circuitTypes: ['مدني كلي', 'إيجارات'],
      },
    ],
    practiceAreas: [
      { key: 'PA1', name: 'تجاري وتوريدات (تجريبي)', code: 'T20-COM' },
      { key: 'PA2', name: 'إيجارات وعقارات (تجريبي)', code: 'T20-RE' },
      { key: 'PA3', name: 'تعويضات ومسؤولية (تجريبي)', code: 'T20-TORT' },
      { key: 'PA4', name: 'صحة توقيع وعقود (تجريبي)', code: 'T20-SIG' },
    ],
    storageLocations: [
      { key: 'SL1', name: 'دولاب أ — رف 1 — حافظة T20-01', code: 'T20-CAB-A-S1-01' },
      { key: 'SL2', name: 'دولاب أ — رف 2 — حافظة T20-02', code: 'T20-CAB-A-S2-02' },
      { key: 'SL3', name: 'دولاب ب — رف 1 — حافظة T20-03', code: 'T20-CAB-B-S1-03' },
      { key: 'SL4', name: 'دولاب ب — رف 2 — حافظة T20-04', code: 'T20-CAB-B-S2-04' },
      { key: 'SL5', name: 'دولاب ب — رف 3 — حافظة T20-05', code: 'T20-CAB-B-S3-05' },
    ],
    parties: [
      {
        key: 'P1',
        kind: 'PERSON',
        name: 'أحمد محمود عبد الرحمن الشربيني',
        email: `p1.sherbiny${emailSuffix}@diwan.test`,
        primaryPhone: '01000000001',
        notes: 'طرف تجريبي — موكل في ملفين مستقلين (M1 و M2) للتأكد من عدم الخلط بين الملفات.',
      },
      {
        key: 'P2',
        kind: 'PERSON',
        name: 'أحمد محمود عبد الرحمن الشرقاوي',
        email: `p2.sharkawy${emailSuffix}@diwan.test`,
        primaryPhone: '01000000002',
        notes: 'طرف تجريبي — اسم مشابه لـ P1 لاختبار دقة الاختيار — خصم في ملف M2.',
      },
      {
        key: 'P3',
        kind: 'ORGANIZATION',
        name: 'شركة النيل للتوريدات التجريبية ش.م.م',
        email: `p3.nile.supplies${emailSuffix}@diwan.test`,
        primaryPhone: '01000000003',
        notes: 'كيان تجريبي — خصم في ملف M1.',
      },
      {
        key: 'P4',
        kind: 'PERSON',
        name: 'سارة حسن مصطفى العطار',
        email: `p4.sara.attar${emailSuffix}@diwan.test`,
        primaryPhone: '01000000004',
        notes: 'طرف تجريبي — الموكل الأول في ملف M3 (تعدد الموكلين).',
      },
      {
        key: 'P5',
        kind: 'PERSON',
        name: 'خالد حسن مصطفى العطار',
        email: `p5.khaled.attar${emailSuffix}@diwan.test`,
        primaryPhone: '01000000005',
        notes: 'طرف تجريبي — الموكل الثاني في ملف M3 (تعدد الموكلين).',
      },
      {
        key: 'P6',
        kind: 'ORGANIZATION',
        name: 'شركة الرواد للنقل والتخزين التجريبية',
        email: `p6.rowad.logistics${emailSuffix}@diwan.test`,
        primaryPhone: '01000000006',
        notes: 'كيان تجريبي — خصم في ملف M3.',
      },
      {
        key: 'P7',
        kind: 'PERSON',
        name: 'محمود فؤاد إبراهيم النجار',
        email: `p7.mahmoud.naggar${emailSuffix}@diwan.test`,
        primaryPhone: '01000000007',
        notes: 'طرف تجريبي — موكل في ملف M4.',
      },
      {
        key: 'P8',
        kind: 'ORGANIZATION',
        name: 'مجموعة الأمل للتطوير العقاري التجريبية',
        email: `p8.amal.dev${emailSuffix}@diwan.test`,
        primaryPhone: '01000000008',
        notes: 'كيان تجريبي — خصم في ملف M4.',
      },
      {
        key: 'P9',
        kind: 'PERSON',
        name: 'منى عبد العزيز سالم الجندي',
        email: `p9.mona.gendi${emailSuffix}@diwan.test`,
        primaryPhone: '01000000009',
        notes: 'طرف تجريبي — موكلة في ملف M5.',
      },
      {
        key: 'P10',
        kind: 'PERSON',
        name: 'عادل عبد الحميد منصور',
        email: `p10.adel.mansour${emailSuffix}@diwan.test`,
        primaryPhone: '01000000010',
        notes: 'طرف تجريبي — خصم في ملف M5.',
      },
    ],
    matters: [
      {
        key: 'M1',
        title: `مطالبة بقيمة توريدات — عقد رقم SUP-2026-410 (بيانات تجريبية)${textTag}`,
        kind: 'LITIGATION',
        practiceAreaKey: 'PA1',
        storageLocationKey: 'SL1',
        paperFileCode: isDateIsolated ? `T20-${dateCompact}-PAPER-01` : 'T20-PAPER-01',
        openingDate: addCalendarDays(referenceDateCairo, -45),
        summary: 'ملف تجريبي يضم درجتي تقاضٍ (أول درجة واستئناف) ونموذج الحسابات الكامل للموكل P1.',
        parties: [
          { partyKey: 'P1', role: 'CLIENT', isPrimaryContact: true, billingEnabled: true },
          { partyKey: 'P3', role: 'OPPONENT', isPrimaryContact: false, billingEnabled: false },
        ],
      },
      {
        key: 'M2',
        title: `فسخ عقد إيجار محل تجاري — شارع التجربة رقم 14 (بيانات تجريبية)${textTag}`,
        kind: 'LITIGATION',
        practiceAreaKey: 'PA2',
        storageLocationKey: 'SL2',
        paperFileCode: isDateIsolated ? `T20-${dateCompact}-PAPER-02` : 'T20-PAPER-02',
        openingDate: addCalendarDays(referenceDateCairo, -30),
        summary: 'ملف ثانٍ لنفس الموكل P1 مع خصم ذي اسم مشابه (P2) وتمرين عكس القيد المالي وتصحيح القرار.',
        parties: [
          { partyKey: 'P1', role: 'CLIENT', isPrimaryContact: true, billingEnabled: true },
          { partyKey: 'P2', role: 'OPPONENT', isPrimaryContact: false, billingEnabled: false },
        ],
      },
      {
        key: 'M3',
        title:
          `دعوى تعويض عن تلف بضاعة وشحنة منقولة بموجب بوليصة رقم BL-2026-8891-EG مع المطالبة بالتعويض المادي والأدبي وفوائد التأخير القانونية — ملف تجريبي طويل العنوان (بيانات تجريبية)${textTag}`,
        kind: 'LITIGATION',
        practiceAreaKey: 'PA3',
        storageLocationKey: 'SL3',
        paperFileCode: isDateIsolated ? `T20-${dateCompact}-PAPER-03` : 'T20-PAPER-03',
        openingDate: addCalendarDays(referenceDateCairo, -20),
        summary: 'ملف تجريبي بعنوان عربي طويل ومعرف مختلط (BL-2026-8891-EG) وموكلين اثنين (P4 و P5).',
        parties: [
          { partyKey: 'P4', role: 'CLIENT', isPrimaryContact: true, billingEnabled: true },
          { partyKey: 'P5', role: 'CLIENT', isPrimaryContact: false, billingEnabled: true },
          { partyKey: 'P6', role: 'OPPONENT', isPrimaryContact: false, billingEnabled: false },
        ],
      },
      {
        key: 'M4',
        title: `تسليم وحدة سكنية — عمارة 7B مشروع التجربة (بيانات تجريبية)${textTag}`,
        kind: 'LITIGATION',
        practiceAreaKey: 'PA2',
        storageLocationKey: 'SL4',
        paperFileCode: isDateIsolated ? `T20-${dateCompact}-PAPER-04` : 'T20-PAPER-04',
        openingDate: addCalendarDays(referenceDateCairo, -15),
        summary: 'ملف تجريبي يحتوي على جلسة خلال 7 أيام ومهمة مكتملة.',
        parties: [
          { partyKey: 'P7', role: 'CLIENT', isPrimaryContact: true, billingEnabled: true },
          { partyKey: 'P8', role: 'OPPONENT', isPrimaryContact: false, billingEnabled: false },
        ],
      },
      {
        key: 'M5',
        title: `دعوى صحة توقيع — عقد بيع ابتدائي REF-2026-05 (بيانات تجريبية)${textTag}`,
        kind: 'LITIGATION',
        practiceAreaKey: 'PA4',
        storageLocationKey: 'SL5',
        paperFileCode: isDateIsolated ? `T20-${dateCompact}-PAPER-05` : 'T20-PAPER-05',
        openingDate: addCalendarDays(referenceDateCairo, -10),
        summary: 'ملف تجريبي يحتوي على جلسة الشهر القادم بدون ساعة محددة.',
        parties: [
          { partyKey: 'P9', role: 'CLIENT', isPrimaryContact: true, billingEnabled: true },
          { partyKey: 'P10', role: 'OPPONENT', isPrimaryContact: false, billingEnabled: false },
        ],
      },
    ],
    proceedings: [
      {
        key: 'PR1A',
        matterKey: 'M1',
        courtKey: 'C1',
        instance: 'FIRST_INSTANCE',
        parentKey: null,
        registerType: 'تجاري كلي',
        numberText: '1420',
        yearLabel: '2026',
        circuit: 'الدائرة 4 تجاري',
        status: 'ACTIVE',
      },
      {
        key: 'PR1B',
        matterKey: 'M1',
        courtKey: 'C2',
        instance: 'APPEAL',
        parentKey: 'PR1A',
        registerType: 'استئناف تجاري',
        numberText: '518',
        yearLabel: '2026',
        circuit: 'الدائرة 2 استئناف تجاري',
        status: 'ACTIVE',
      },
      {
        key: 'PR2A',
        matterKey: 'M2',
        courtKey: 'C3',
        instance: 'FIRST_INSTANCE',
        parentKey: null,
        registerType: 'إيجارات كلي',
        numberText: '2305',
        yearLabel: '2026',
        circuit: 'الدائرة 7 إيجارات',
        status: 'ACTIVE',
      },
      {
        key: 'PR3A',
        matterKey: 'M3',
        courtKey: 'C1',
        instance: 'FIRST_INSTANCE',
        parentKey: null,
        registerType: 'مدني كلي',
        numberText: '889',
        yearLabel: '2026',
        circuit: 'الدائرة 9 مدني',
        status: 'ACTIVE',
      },
      {
        key: 'PR4A',
        matterKey: 'M4',
        courtKey: 'C3',
        instance: 'FIRST_INSTANCE',
        parentKey: null,
        registerType: 'مدني كلي',
        numberText: '3112',
        yearLabel: '2026',
        circuit: 'الدائرة 3 مدني',
        status: 'ACTIVE',
      },
      {
        key: 'PR5A',
        matterKey: 'M5',
        courtKey: 'C1',
        instance: 'FIRST_INSTANCE',
        parentKey: null,
        registerType: 'صحة توقيع',
        numberText: '409',
        yearLabel: '2026',
        circuit: 'الدائرة 1 صحة توقيع',
        status: 'ACTIVE',
      },
    ],
    hearings: [
      {
        key: 'H1',
        proceedingKey: 'PR1A',
        hearingDate: referenceDateCairo,
        hearingTime: '10:00',
        courtHall: 'قاعة 4 — الدور الثاني',
        purpose: `جلسة اليوم (وقت معروف) — لتسجيل نتيجة وتأجيل تجريبي (T20)${textTag}`,
        rollNumber: '12',
        scenarioTag: 'today-known-time-result-drill',
      },
      {
        key: 'H2',
        proceedingKey: 'PR1B',
        hearingDate: referenceDateCairo,
        hearingTime: null,
        courtHall: 'قاعة 2 — مبنى الاستئناف',
        purpose: `جلسة استئناف اليوم (الساعة غير محددة) — للتمييز بين أول درجة والاستئناف${textTag}`,
        rollNumber: '07',
        scenarioTag: 'today-unknown-time-appeal',
      },
      {
        key: 'H3',
        proceedingKey: 'PR2A',
        hearingDate: referenceDateCairo,
        hearingTime: '11:30',
        courtHall: 'قاعة 7 — الدور الأرضي',
        purpose: `جلسة اليوم في الملف الثاني لنفس الموكل P1 — محكمة جنوب الجيزة${textTag}`,
        rollNumber: '24',
        scenarioTag: 'today-same-client-second-matter',
      },
      {
        key: 'H4',
        proceedingKey: 'PR3A',
        hearingDate: addCalendarDays(referenceDateCairo, 1),
        hearingTime: '09:30',
        courtHall: 'قاعة 9 — الدور الثالث',
        purpose: `جلسة الغد (مرتبطة بمهمة تحضير تجريبية)${textTag}`,
        rollNumber: '19',
        scenarioTag: 'tomorrow-linked-task',
      },
      {
        key: 'H5',
        proceedingKey: 'PR4A',
        hearingDate: addCalendarDays(referenceDateCairo, 4),
        hearingTime: '10:30',
        courtHall: 'قاعة 3 — الدور الأول',
        purpose: `جلسة خلال 7 أيام — تقديم أصل عقد التخصيص التجريبي${textTag}`,
        rollNumber: '31',
        scenarioTag: 'within-7-days',
      },
      {
        key: 'H6',
        proceedingKey: 'PR5A',
        hearingDate: addCalendarDays(referenceDateCairo, 21),
        hearingTime: null,
        courtHall: 'قاعة 1 — الدور الأرضي',
        purpose: `جلسة الشهر القادم (الساعة غير محددة)${textTag}`,
        rollNumber: '04',
        scenarioTag: 'next-month-unknown-time',
      },
      {
        key: 'H7',
        proceedingKey: 'PR2A',
        hearingDate: addCalendarDays(referenceDateCairo, -3),
        hearingTime: '09:00',
        courtHall: 'قاعة 7 — الدور الأرضي',
        purpose: `جلسة سابقة بنتيجة مسجلة — مخصصة لتمرين تصحيح النتيجة مع ذكر السبب${textTag}`,
        rollNumber: '15',
        scenarioTag: 'correction-with-reason-drill',
        preRecordedResult: {
          decisionText: 'تأجيل لتقديم صورة ضوئية من عقد الإيجار التجريبي (قرار تجريبي أولي)',
          summary: 'نتيجة تجريبية أولية مسجلة مسبقاً لتجربة التصحيح مع إبقاء النسخة السابقة واضحة.',
          attendanceNote: 'حضور الوكيل التجريبي',
        },
      },
    ],
    tasks: [
      {
        key: 'T1',
        matterKey: 'M1',
        proceedingKey: 'PR1A',
        hearingKey: 'H1',
        title: `مراجعة فواتير التوريدات SUP-2026-410 قبل جلسة اليوم (مهمة عاجلة تجريبية)${textTag}`,
        details: 'مهمة متابعة عاجلة مرتبطة بجلسة اليوم H1 في أول درجة.',
        dueDate: referenceDateCairo,
        priority: 'URGENT',
        initialStatus: 'OPEN',
      },
      {
        key: 'T2',
        matterKey: 'M3',
        proceedingKey: 'PR3A',
        hearingKey: 'H4',
        title: `تجهيز حافظة مستندات بوليصة BL-2026-8891-EG لجلسة الغد (تجريبي)${textTag}`,
        details: 'مهمة عادية مرتبطة بجلسة الغد H4.',
        dueDate: addCalendarDays(referenceDateCairo, 1),
        priority: 'NORMAL',
        initialStatus: 'OPEN',
      },
      {
        key: 'T3',
        matterKey: 'M2',
        proceedingKey: 'PR2A',
        hearingKey: null,
        title: `الاتصال بالموكل لاستلام أصل الإنذار — مهمة متأخرة تجريبية${textTag}`,
        details: 'مهمة متأخرة عمداً للتدريب على متابعة العمل المتأخر.',
        dueDate: addCalendarDays(referenceDateCairo, -2),
        priority: 'HIGH',
        initialStatus: 'OPEN',
      },
      {
        key: 'T4',
        matterKey: 'M4',
        proceedingKey: 'PR4A',
        hearingKey: null,
        title: `فحص مطابقة عنوان الوحدة 7B مع الحافظة الورقية T20-PAPER-04 (مكتملة تجريبية)${textTag}`,
        details: 'مهمة مكتملة مسبقاً عبر أمر completeTask.',
        dueDate: addCalendarDays(referenceDateCairo, -1),
        priority: 'LOW',
        initialStatus: 'DONE',
      },
      {
        key: 'T5',
        matterKey: 'M1',
        proceedingKey: 'PR1A',
        hearingKey: 'H1',
        title: `إعداد مذكرة رد تعقيبية بعد الجلسة (مهمة متابعة تجريبية)${textTag}`,
        details: 'مهمة متابعة مرتبطة بجلسة اليوم H1.',
        dueDate: addCalendarDays(referenceDateCairo, 2),
        priority: 'NORMAL',
        initialStatus: 'OPEN',
      },
    ],
    deadlines: [
      {
        key: 'DL1',
        matterKey: 'M1',
        proceedingKey: 'PR1A',
        actionDescription: `ميعاد قانوني مسودة — إيداع مذكرة دفاع تكميلية (يحتاج مراجعة يدوية)${textTag}`,
        dueDate: addCalendarDays(referenceDateCairo, 10),
        source: 'إدخال تجريبي يدوي — قرار محكمة مفترض (لا يُعتمد تلقائياً)',
        calculationNotes: 'مسودة تجريبية للتأكد من بقاء الموعد غير مؤكد قبل مراجعة المحامي.',
        confirmInSetup: false,
      },
      {
        key: 'DL2',
        matterKey: 'M3',
        proceedingKey: 'PR3A',
        actionDescription: `ميعاد قانوني تجريبي مؤكد يدوياً — تقديم تقرير الخبير التوضيحي${textTag}`,
        dueDate: addCalendarDays(referenceDateCairo, 14),
        source: 'إدخال تجريبي يدوي مع تأكيد صريح في التجهيز (T20 Fixture Setup)',
        calculationNotes: 'تم تأكيده يدوياً بواسطة الحساب التجريبي كمثال على سجل المراجعة البشرية.',
        confirmInSetup: true,
      },
    ],
    documents: [
      {
        key: 'D1',
        matterKey: 'M1',
        proceedingKey: 'PR1A',
        title: `حافظة مستندات التوريدات — 20 صفحة فعلية (بيانات تجريبية)${textTag}`,
        type: 'EVIDENCE',
        fileName: 'T20-حافظة-مستندات-20-صفحة-تجريبي.pdf',
        mimeType: 'application/pdf',
        originalPresent: 'YES',
        originalLocation: 'دولاب أ — رف 1 — حافظة T20-01',
        description: 'مستند تجريبي — لا يحتوي على بيانات حقيقية (20 صفحة فعلية).',
        hasSecondVersion: false,
      },
      {
        key: 'D2',
        matterKey: 'M1',
        proceedingKey: 'PR1A',
        title: `صورة موبايل لإيصال توريد تجريبي SUP-2026-410${textTag}`,
        type: 'EVIDENCE',
        fileName: 'T20-صورة-موبايل-تجريبية-SUP-2026-410.jpg',
        mimeType: 'image/jpeg',
        originalPresent: 'NO',
        originalLocation: 'الأصل لدى الموكل — هذه نسخة مصورة تجريبية فقط',
        description: 'مستند تجريبي — للتمييز بين النسخة الرقمية ومكان الأصل الورقي.',
        hasSecondVersion: false,
      },
      {
        key: 'D3',
        matterKey: 'M3',
        proceedingKey: 'PR3A',
        title:
          `مستند تجريبي طويل الاسم جداً يتضمن بوليصة الشحن المختلطة BL-2026-8891-EG وتفاصيل المطالبة بالتعويض التجريبي${textTag}`,
        type: 'CORRESPONDENCE',
        fileName: 'T20-مستند-طويل-الاسم-مع-مرجع-BL-2026-8891-EG-بيانات-تجريبية.pdf',
        mimeType: 'application/pdf',
        originalPresent: 'YES',
        originalLocation: 'دولاب ب — رف 1 — حافظة T20-03',
        description: 'مستند تجريبي — نص عربي وإنجليزي مختلط لاختبار عرض الأسماء الطويلة.',
        hasSecondVersion: false,
      },
      {
        key: 'D4',
        matterKey: 'M2',
        proceedingKey: 'PR2A',
        title: `مسودة عقد الإيجار التجريبي — سجل إصدارات متعددة${textTag}`,
        type: 'MEMORANDUM',
        fileName: 'T20-عقد-إيجار-تجريبي-v1.pdf',
        mimeType: 'application/pdf',
        originalPresent: 'YES',
        originalLocation: 'دولاب أ — رف 2 — حافظة T20-02',
        description: 'مستند تجريبي — يبدأ بنسختين محفوظتين (v1 ثم v2) ومجهز لرفع نسخة جديدة دون فقد السابقة.',
        hasSecondVersion: true,
      },
    ],
  };
}
