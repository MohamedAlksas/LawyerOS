import { normalizeArabicText } from '@/lib/normalization';
import type { UnifiedSearchResultItem } from '@/modules/matters/matter-types';

export interface CommandPaletteScreen {
  id: string;
  label: string;
  subtitle: string;
  keywords: string;
  href: string;
}

export type CommandPaletteOption =
  | {
      kind: 'screen';
      id: string;
      label: string;
      subtitle: string;
      href: string;
      badge: string;
    }
  | {
      kind: 'entity';
      id: string;
      entityType: UnifiedSearchResultItem['entityType'];
      label: string;
      subtitle?: string;
      code?: string;
      href: string;
      badge: string;
      isArchived: boolean;
    };

export const COMMAND_PALETTE_SCREENS: readonly CommandPaletteScreen[] = [
  {
    id: 'screen-home',
    label: 'الرئيسية',
    subtitle: 'لوحة المتابعة العامة والملخص',
    keywords: 'الرئيسية لوحة المتابعة البداية home dashboard',
    href: '/',
  },
  {
    id: 'screen-today',
    label: 'أجندة اليوم',
    subtitle: 'جلسات ومهام ومواعيد اليوم',
    keywords: 'اجندة اليوم جلسات اليوم عمل اليوم today',
    href: '/today',
  },
  {
    id: 'screen-agenda',
    label: 'جدول الجلسات والأجندة',
    subtitle: 'عرض التقويم والجلسات القادمة',
    keywords: 'جدول الجلسات الاجندة تقويم مواعيد جلسة agenda hearings',
    href: '/agenda',
  },
  {
    id: 'screen-inbox',
    label: 'صندوق التنبيهات',
    subtitle: 'التنبيهات الواردة ومهام التذكير وإعداداتها',
    keywords: 'صندوق التنبيهات تذكيرات اشعارات تنبيه inbox reminders notifications',
    href: '/inbox',
  },
  {
    id: 'screen-tasks',
    label: 'المهام الإجرائية',
    subtitle: 'متابعة وإنجاز مهام المكتب',
    keywords: 'المهام مهمة عمل اجراء tasks',
    href: '/tasks',
  },
  {
    id: 'screen-deadlines',
    label: 'المواعيد القانونية',
    subtitle: 'مواعيد الاستئناف والطعن والمهل المؤكدة',
    keywords: 'المواعيد القانونية ميعاد مهلة استئناف نقض طعن deadlines',
    href: '/deadlines',
  },
  {
    id: 'screen-matters',
    label: 'ملفات القضايا',
    subtitle: 'عرض وإدارة ملفات القضايا والقيود',
    keywords: 'ملفات القضايا قضية دعوى ملف قيد matters cases',
    href: '/matters',
  },
  {
    id: 'screen-parties',
    label: 'دليل الأطراف',
    subtitle: 'الموكلون والخصوم وأرقام الهواتف والتوكيلات',
    keywords: 'دليل الاطراف موكل موكلين عميل خصم توكيل parties clients',
    href: '/parties',
  },
  {
    id: 'screen-documents',
    label: 'المستندات',
    subtitle: 'أرشيف المستندات والملفات الخاصة',
    keywords: 'المستندات مستند ورق حافظة ملفات ارشيف documents files',
    href: '/documents',
  },
  {
    id: 'screen-finance',
    label: 'الحسابات',
    subtitle: 'الأتعاب والمصروفات والدفعات والأمانات',
    keywords: 'الحسابات المالية اتعاب مصروفات دفعة ايصال امانة finance ledger',
    href: '/finance',
  },
  {
    id: 'screen-reports',
    label: 'التقارير والطباعة',
    subtitle: 'كشوف الجلسات وملخصات القضايا والإيصالات والتصدير الخاص',
    keywords: 'التقارير الطباعة تصدير pdf csv zip كشف حساب ايصال reports print export',
    href: '/reports',
  },
  {
    id: 'screen-imports',
    label: 'استيراد البيانات',
    subtitle: 'استيراد محدود لقالب CSV التجريبي ومعاينة الأخطاء والاعتماد',
    keywords: 'استيراد البيانات ترحيل ورقي csv import migration',
    href: '/imports',
  },
  {
    id: 'screen-search',
    label: 'البحث الموحد',
    subtitle: 'البحث المتقدم والتصفية والأرشيف',
    keywords: 'البحث الموحد بحث متقدم تصفية search',
    href: '/search',
  },
  {
    id: 'screen-security',
    label: 'إعدادات الأمان',
    subtitle: 'كلمة المرور والتحقق الثنائي وإدارة الجلسات',
    keywords: 'اعدادات الامان كلمة المرور تحقق ثنائي جلسات security mfa',
    href: '/settings/security',
  },
  {
    id: 'screen-reference',
    label: 'إعدادات المراجع',
    subtitle: 'المحاكم وأنواع القضايا وأماكن حفظ الأوراق',
    keywords: 'اعدادات المراجع محاكم محكمة انواع القضايا اماكن الحفظ reference settings',
    href: '/settings/reference',
  },
  {
    id: 'screen-operations',
    label: 'حالة التشغيل والنظام',
    subtitle: 'مراقبة صحة قاعدة البيانات وعامل الخلفية والنسخ الاحتياطي والتخزين',
    keywords: 'حالة التشغيل النظام صحة الخادم النسخ الاحتياطي التخزين القرص operations health status',
    href: '/settings/operations',
  },
] as const;

export const ENTITY_BADGE_LABELS: Record<UnifiedSearchResultItem['entityType'], string> = {
  MATTER: 'ملف قضية',
  PROCEEDING: 'قيد قضائي',
  PARTY: 'طرف / موكل',
  DOCUMENT: 'مستند',
};

export function filterCommandPaletteScreens(query: string): CommandPaletteScreen[] {
  const normalizedQuery = normalizeArabicText(query);
  if (!normalizedQuery) {
    return [...COMMAND_PALETTE_SCREENS];
  }
  const tokens = normalizedQuery.split(' ').filter(Boolean);

  const scored: Array<{ screen: CommandPaletteScreen; score: number; index: number }> = [];
  COMMAND_PALETTE_SCREENS.forEach((screen, index) => {
    const labelNorm = normalizeArabicText(screen.label);
    const subtitleNorm = normalizeArabicText(screen.subtitle);
    const haystack = normalizeArabicText(`${screen.label} ${screen.subtitle} ${screen.keywords} ${screen.href}`);
    if (!tokens.every((token) => haystack.includes(token))) {
      return;
    }

    let score = 0;
    if (labelNorm.includes(normalizedQuery)) {
      score += 4;
    } else if (tokens.every((token) => labelNorm.includes(token))) {
      score += 3;
    } else if (tokens.some((token) => labelNorm.includes(token))) {
      score += 2;
    }
    if (subtitleNorm.includes(normalizedQuery)) {
      score += 1;
    }
    scored.push({ screen, score, index });
  });

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return scored.map((entry) => entry.screen);
}

export function buildCommandPaletteOptions(
  query: string,
  entityResults: UnifiedSearchResultItem[],
): CommandPaletteOption[] {
  const entities: CommandPaletteOption[] = entityResults.map((item) => ({
    kind: 'entity',
    id: `entity-${item.entityType}-${item.id}`,
    entityType: item.entityType,
    label: item.title,
    subtitle: item.subtitle,
    code: item.code,
    href: item.href,
    badge: ENTITY_BADGE_LABELS[item.entityType],
    isArchived: item.isArchived,
  }));

  const screens: CommandPaletteOption[] = filterCommandPaletteScreens(query).map((screen) => ({
    kind: 'screen',
    id: screen.id,
    label: screen.label,
    subtitle: screen.subtitle,
    href: screen.href,
    badge: 'شاشة',
  }));

  if (query.trim().length >= 2) {
    return [...entities, ...screens];
  }
  return screens;
}

export function isCommandPaletteShortcut(event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
    return false;
  }
  const key = event.key.toLowerCase();
  return key === 'k' || event.code === 'KeyK';
}
