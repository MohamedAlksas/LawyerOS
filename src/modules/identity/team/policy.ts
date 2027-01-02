import { z } from 'zod';

// Labels and grants are versioned together. An unknown key never becomes a capability.
export const catalogue = {
  M01: ['مشاهدة القضايا', 'all'],
  M02: ['إنشاء قضية جديدة', 'on'],
  M03: ['تعديل بيانات القضايا', 'all'],
  M04: ['إضافة وتعديل القيود القضائية', 'on'],
  M05: ['إضافة استئناف أو نقض', 'on'],
  M06: ['إضافة ملاحظات', 'on'],
  M07: ['تعديل الملاحظات', 'own'],
  M08: ['إسناد قضية لمحامٍ آخر', 'off'],
  M09: ['إغلاق وأرشفة القضايا', 'off'],
  M10: ['إعادة فتح قضية مؤرشفة', 'off'],
  H01: ['مشاهدة الجلسات', 'all'],
  H02: ['جدولة جلسة جديدة', 'on'],
  H03: ['تعديل موعد جلسة', 'on'],
  H04: ['تسجيل نتيجة جلسة', 'on'],
  H05: ['تصحيح نتيجة مسجلة', 'off'],
  H06: ['إلغاء جلسة', 'off'],
  H07: ['استخدام وضع المحكمة', 'on'],
  H08: ['طباعة رول الجلسات', 'on'],
  H09: ['تكليف محامٍ بالحضور', 'off'],
  H10: ['إضافة المواعيد القانونية', 'on'],
  H11: ['اعتماد المواعيد القانونية', 'off'],
  P01: ['مشاهدة الأسماء والبيانات الأساسية', 'on'],
  P02: ['إضافة موكل أو طرف جديد', 'on'],
  P03: ['تعديل بيانات الأطراف', 'on'],
  P04: ['مشاهدة أرقام الهواتف', 'on'],
  P05: ['مشاهدة العناوين', 'on'],
  P06: ['إظهار الرقم القومي كاملًا', 'off'],
  P07: ['مشاهدة التوكيلات', 'on'],
  P08: ['إضافة وتعديل التوكيلات', 'on'],
  P09: ['تصدير بيانات الموكلين', 'off'],
  D01: ['معاينة المستندات', 'on'],
  D02: ['رفع مستندات', 'on'],
  D03: ['استخدام السكانر', 'on'],
  D04: ['تحميل المستندات', 'on'],
  D05: ['طباعة المستندات', 'on'],
  D06: ['تعديل اسم وتصنيف المستند', 'on'],
  D07: ['رفع إصدار جديد', 'off'],
  D08: ['تحميل مستندات القضية دفعة واحدة', 'off'],
  D09: ['مشاهدة المستندات السرية', 'off'],
  T01: ['مشاهدة مهامي', 'on'],
  T02: ['مشاهدة مهام الآخرين', 'on'],
  T03: ['إنشاء مهمة لنفسي', 'on'],
  T04: ['إنشاء مهمة لمحامٍ آخر', 'off'],
  T05: ['تعديل مهامي', 'on'],
  T06: ['تعديل مهام الآخرين', 'off'],
  T07: ['إتمام مهامي', 'on'],
  T08: ['اعتماد إتمام مهام الآخرين', 'off'],
  R01: ['تقارير القضايا', 'on'],
  R02: ['تقارير الجلسات', 'on'],
  R03: ['تقارير المهام', 'on'],
  R04: ['سجل نشاط القضية', 'on'],
  R05: ['معرفة من عدّل البيانات', 'on'],
  R06: ['تفاصيل التعديلات السابقة', 'on'],
  R07: ['سجل نشاط المكتب بالكامل', 'off'],
  R08: ['تصدير التقارير غير المالية', 'off'],
} as const;
export type Action = keyof typeof catalogue;
export const actions = Object.keys(catalogue) as Action[];
export const presets = ['office', 'senior', 'hearings', 'trainee', 'reader', 'custom'] as const;
type Preset = (typeof presets)[number];
const level = z.enum(['all', 'assigned', 'own', 'on', 'off']);
type Level = z.infer<typeof level>;
type Grants = Record<Action, Level>;

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const accessSchema = z.strictObject({
  S01: z.literal(true), // Office network and handset attestations are unavailable.
  S02: z.literal(true),
  S03: z.boolean(),
  S04: z.boolean(),
  S05: z.literal(3),
  S06: z.literal(true),
  S07: z
    .strictObject({ start: clock, end: clock })
    .refine((h) => h.start !== h.end)
    .nullable(),
  S08: z.iso.datetime().nullable(),
});
export type Access = z.infer<typeof accessSchema>;

function validLevel(key: Action, value: Level) {
  if (value === 'off') return true;
  if (key === 'R07') return false;
  if (key === 'M07') return value === 'all' || value === 'own';
  if (key === 'M01' || key === 'M03' || key === 'H01')
    return value === 'all' || value === 'assigned';
  return value === 'on';
}

// A complete snapshot is required on read. Never silently repair a corrupt saved policy.
export const policySchema = z.strictObject({
  version: z.literal(1),
  preset: z.enum(presets),
  grants: z.record(z.enum(actions), level).refine((g) => actions.every((k) => validLevel(k, g[k]))),
  access: accessSchema,
});
export type Policy = z.infer<typeof policySchema>;

const limited: Record<Exclude<Preset, 'office' | 'senior'>, Action[]> = {
  hearings: [
    'M01',
    'M06',
    'M07',
    'H01',
    'H02',
    'H04',
    'H07',
    'H08',
    'P01',
    'D01',
    'D04',
    'T01',
    'T03',
    'T07',
    'R05',
  ],
  trainee: ['M01', 'M06', 'M07', 'H01', 'P01', 'T01', 'T07', 'R05'],
  reader: ['M01', 'H01', 'P01', 'D01', 'T01', 'R05'],
  custom: [],
};

export function presetPolicy(preset: Preset): Policy {
  const grants = {} as Grants;
  for (const key of actions) {
    const included = preset === 'office' || preset === 'senior' || limited[preset].includes(key);
    grants[key] = included ? catalogue[key][1] : 'off';
  }
  if (preset === 'senior') {
    Object.assign(grants, { M08: 'on', H09: 'on', T04: 'on', T06: 'on', T08: 'on' });
  }
  return policySchema.parse({
    version: 1,
    preset,
    grants,
    access: {
      S01: true,
      S02: true,
      S03: true,
      S04: true,
      S05: 3,
      S06: true,
      S07: null,
      S08: null,
    },
  });
}

const cairoClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Cairo',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
});
export function withinHours(access: Access, now: Date) {
  if (!Number.isFinite(now.getTime()) || (access.S08 && now.getTime() >= Date.parse(access.S08)))
    return false;
  if (!access.S07) return true;
  const { start, end } = access.S07;
  const time = cairoClock.format(now);
  return start < end ? time >= start && time < end : time >= start || time < end;
}

export type LoginEvidence = {
  method: 'password_totp' | 'backup_code' | 'passkey_uv';
  registeredProfiles: number;
  rememberedAt?: Date;
};

export function allowsLogin(access: Access, proof: LoginEvidence, now: Date) {
  if (
    !withinHours(access, now) ||
    !Number.isInteger(proof.registeredProfiles) ||
    proof.registeredProfiles < 1 ||
    proof.registeredProfiles > access.S05
  )
    return false;
  if (
    proof.method !== 'password_totp' &&
    proof.method !== 'backup_code' &&
    !(proof.method === 'passkey_uv' && access.S03)
  )
    return false;
  if (proof.rememberedAt !== undefined) {
    const age = now.getTime() - proof.rememberedAt.getTime();
    return access.S04 && proof.method !== 'backup_code' && age >= 0 && age < 7 * 86400_000;
  }
  return true;
}

const prerequisites: Partial<Record<Action, Action[]>> = {
  M05: ['M04'],
  P08: ['P07'],
  D03: ['D02'],
  D07: ['D02'],
  D08: ['D04'],
  T06: ['T02'],
  T08: ['T02'],
  R02: ['H01'],
  R06: ['R04'],
};

// Only server projections may supply these facts. No request DTO accepts them.
export interface RecordFacts {
  matterAssigned: boolean;
  hearingAssigned?: boolean;
  ownNote?: boolean;
  ownTask?: boolean;
  visibility?: 'SHARED' | 'CONFIDENTIAL' | 'OWNER_ONLY';
  fresh?: boolean;
  domain: 'office' | 'financial' | 'private';
}

export function permits(policy: Policy, action: Action, facts: RecordFacts): boolean {
  if (facts.domain !== 'office' || !Object.hasOwn(catalogue, action) || action === 'R07')
    return false;
  const g = policy.grants;
  const enabled = (id: Action) => {
    const value = g[id];
    if (!validLevel(id, value)) return false;
    if (value === 'assigned')
      return id === 'H01' ? facts.hearingAssigned === true : facts.matterAssigned === true;
    if (value === 'own') return facts.ownNote === true;
    return value === 'all' || value === 'on';
  };
  if (!enabled(action) || prerequisites[action]?.some((id) => !enabled(id))) return false;
  if (action === 'M02') return g.M01 === 'all';
  if (!enabled('M01')) return false;
  if (action.startsWith('H') && !enabled('H01')) return false;
  if (action.startsWith('P') && !enabled('P01')) return false;
  if (action === 'P06' && !facts.fresh) return false;
  if (action.startsWith('D')) {
    if (!enabled('D01')) return false;
    if (facts.visibility !== 'SHARED' && !(facts.visibility === 'CONFIDENTIAL' && enabled('D09')))
      return false;
  }
  if (action.startsWith('T')) {
    if (facts.ownTask === undefined) return false;
    return ['T01', 'T03', 'T05', 'T07'].includes(action)
      ? facts.ownTask && enabled('T01')
      : !facts.ownTask && enabled('T02');
  }
  if (action === 'R03')
    return facts.ownTask === true ? enabled('T01') : facts.ownTask === false && enabled('T02');
  return true;
}

export function partyFields(policy: Policy, facts: RecordFacts) {
  return {
    basic: permits(policy, 'P01', facts),
    phones: permits(policy, 'P04', facts),
    address: permits(policy, 'P05', facts),
    identity: permits(policy, 'P06', facts),
    authorizations: permits(policy, 'P07', facts),
  };
}
