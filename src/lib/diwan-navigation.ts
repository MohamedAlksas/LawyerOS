import type { UserRole } from '@/modules/identity/types';

export type DiwanNavIconKey =
  | 'home'
  | 'agenda'
  | 'matters'
  | 'parties'
  | 'documents'
  | 'finance'
  | 'reports'
  | 'settings'
  | 'operations';

export interface DiwanNavDestination {
  id: string;
  label: string;
  href: string;
  testId: string;
  icon: DiwanNavIconKey;
  matchPrefixes: readonly string[];
  exactOnly?: boolean;
  dividerBefore?: boolean;
}

export interface DiwanDrawerSubLink {
  id: string;
  label: string;
  href: string;
  testId: string;
}

export const OWNER_NAV_DESTINATIONS: readonly DiwanNavDestination[] = [
  {
    id: 'home',
    label: 'الرئيسية',
    href: '/',
    testId: 'nav-link-home',
    icon: 'home',
    matchPrefixes: ['/'],
    exactOnly: true,
  },
  {
    id: 'agenda',
    label: 'الأجندة',
    href: '/agenda',
    testId: 'nav-link-agenda',
    icon: 'agenda',
    matchPrefixes: ['/agenda', '/today', '/deadlines', '/tasks', '/hearings'],
  },
  {
    id: 'matters',
    label: 'القضايا',
    href: '/matters',
    testId: 'nav-link-matters',
    icon: 'matters',
    matchPrefixes: ['/matters'],
  },
  {
    id: 'parties',
    label: 'الأشخاص والجهات',
    href: '/parties',
    testId: 'nav-link-parties',
    icon: 'parties',
    matchPrefixes: ['/parties'],
  },
  {
    id: 'documents',
    label: 'المستندات',
    href: '/documents',
    testId: 'nav-link-documents',
    icon: 'documents',
    matchPrefixes: ['/documents'],
  },
  {
    id: 'finance',
    label: 'الحسابات',
    href: '/finance',
    testId: 'nav-link-finance',
    icon: 'finance',
    matchPrefixes: ['/finance'],
    dividerBefore: true,
  },
  {
    id: 'reports',
    label: 'التقارير',
    href: '/reports',
    testId: 'nav-link-reports',
    icon: 'reports',
    matchPrefixes: ['/reports'],
  },
  {
    id: 'settings',
    label: 'الإعدادات',
    href: '/settings',
    testId: 'nav-link-settings',
    icon: 'settings',
    matchPrefixes: ['/settings', '/imports'],
  },
] as const;

export const MAINTAINER_SIDEBAR_DESTINATIONS: readonly DiwanNavDestination[] = [
  {
    id: 'home',
    label: 'الرئيسية',
    href: '/',
    testId: 'nav-link-home',
    icon: 'home',
    matchPrefixes: ['/'],
    exactOnly: true,
  },
  {
    id: 'operations',
    label: 'حالة التشغيل',
    href: '/settings/operations',
    testId: 'nav-link-operations',
    icon: 'operations',
    matchPrefixes: ['/settings/operations'],
  },
] as const;

export const MAINTAINER_DRAWER_DESTINATIONS: readonly DiwanNavDestination[] = [
  ...MAINTAINER_SIDEBAR_DESTINATIONS,
  {
    id: 'settings',
    label: 'الإعدادات',
    href: '/settings',
    testId: 'nav-link-settings',
    icon: 'settings',
    matchPrefixes: ['/settings'],
    exactOnly: true,
    dividerBefore: true,
  },
] as const;

export const OWNER_DRAWER_SUB_LINKS: readonly DiwanDrawerSubLink[] = [
  { id: 'today', label: 'أجندة اليوم', href: '/today', testId: 'nav-link-today' },
  { id: 'deadlines', label: 'المواعيد القانونية', href: '/deadlines', testId: 'nav-link-deadlines' },
  { id: 'tasks', label: 'المهام الإجرائية', href: '/tasks', testId: 'nav-link-tasks' },
  { id: 'search', label: 'البحث الموحد', href: '/search', testId: 'nav-link-search' },
  { id: 'inbox', label: 'صندوق التنبيهات', href: '/inbox', testId: 'nav-link-inbox' },
  { id: 'security', label: 'إعدادات الأمان', href: '/settings/security', testId: 'nav-link-security' },
  { id: 'reference', label: 'المحاكم والمراجع', href: '/settings/reference', testId: 'nav-link-reference' },
  { id: 'operations', label: 'حالة التشغيل', href: '/settings/operations', testId: 'nav-link-operations' },
  { id: 'imports', label: 'استيراد البيانات', href: '/imports', testId: 'nav-link-imports' },
] as const;

export function getSidebarDestinations(userRole?: UserRole): readonly DiwanNavDestination[] {
  if (userRole === 'OWNER') return OWNER_NAV_DESTINATIONS;
  if (userRole === 'MAINTAINER') return MAINTAINER_SIDEBAR_DESTINATIONS;
  return [OWNER_NAV_DESTINATIONS[0]];
}

export function getDrawerDestinations(userRole?: UserRole): readonly DiwanNavDestination[] {
  if (userRole === 'OWNER') return OWNER_NAV_DESTINATIONS;
  if (userRole === 'MAINTAINER') return MAINTAINER_DRAWER_DESTINATIONS;
  return [OWNER_NAV_DESTINATIONS[0]];
}

export function isDestinationActive(pathname: string, dest: DiwanNavDestination): boolean {
  if (dest.exactOnly) {
    return pathname === dest.href;
  }
  return dest.matchPrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

export function getRoleDisplayLabel(userRole?: UserRole): string {
  if (userRole === 'OWNER') return 'مالك المكتب';
  if (userRole === 'MAINTAINER') return 'مسؤول التشغيل';
  return 'حساب المكتب';
}