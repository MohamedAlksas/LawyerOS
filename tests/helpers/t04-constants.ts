/**
 * T04 interface-contract constants.
 *
 * Every value here is copied from `docs/assignments/T04-interface-contract.md`
 * (v1.0.0, commit 69950dc). Tests import these names instead of scattering
 * Arabic copy and test ids, so a contract revision has one place to update.
 */

export const T04_TEST_IDS = {
  skipLink: 'skip-to-content',
  appHeader: 'app-header',
  drawerToggle: 'drawer-toggle-button',
  desktopSidebar: 'desktop-sidebar',
  desktopNav: 'desktop-nav',
  tabletDrawer: 'tablet-drawer',
  drawerClose: 'drawer-close-button',
  drawerBackdrop: 'drawer-backdrop',
  mobileBottomNav: 'mobile-bottom-nav',
  mainContent: 'main-content',
  userIdentityBadge: 'user-identity-badge',
  connectivityBanner: 'connectivity-banner',
  emptyState: 'dashboard-empty-state',
  emptyStateSecurityAction: 'empty-state-security-action',
  loadingIndicator: 'loading-indicator',
  errorContainer: 'error-container',
  errorRetryButton: 'error-retry-button',
  sessionExpiredAlert: 'session-expired-alert',
  navHome: 'nav-link-home',
  navToday: 'nav-link-today',
  navAgenda: 'nav-link-agenda',
  navTasks: 'nav-link-tasks',
  navDeadlines: 'nav-link-deadlines',
  navMatters: 'nav-link-matters',
  navParties: 'nav-link-parties',
  navDocuments: 'nav-link-documents',
  navFinance: 'nav-link-finance',
  navReports: 'nav-link-reports',
  navReference: 'nav-link-reference',
  navOperations: 'nav-link-operations',
  navSecurity: 'nav-link-security',
  navSettings: 'nav-link-settings',
  drawerSubSecurity: 'drawer-sub-nav-link-security',
  drawerSubSearch: 'drawer-sub-nav-link-search',
  mobileQuickAdd: 'mobile-quick-add-button',
  mobileNavMenu: 'mobile-nav-menu',
  navOperationsMobile: 'nav-link-operations-mobile',
  dashboardHome: 'dashboard-home',
  navSearch: 'nav-link-search',
  navLogout: 'nav-button-logout',
} as const;

export type T04TestId = (typeof T04_TEST_IDS)[keyof typeof T04_TEST_IDS];

export const T04_ROUTES = {
  home: '/',
  today: '/today',
  inbox: '/inbox',
  agenda: '/agenda',
  tasks: '/tasks',
  deadlines: '/deadlines',
  login: '/login',
  verify: '/verify',
  matters: '/matters',
  parties: '/parties',
  documents: '/documents',
  finance: '/finance',
  reports: '/reports',
  imports: '/imports',
  settings: '/settings',
  reference: '/settings/reference',
  operations: '/settings/operations',
  security: '/settings/security',
  search: '/search',
  offline: '/offline',
  offlineHtml: '/offline.html',
  manifest: '/manifest.webmanifest',
} as const;

/** The only destinations the navigation shell may expose (section 4.2). */
export const T04_ALLOWED_NAV_HREFS: readonly string[] = [
  T04_ROUTES.home,
  T04_ROUTES.today,
  T04_ROUTES.inbox,
  T04_ROUTES.agenda,
  T04_ROUTES.tasks,
  T04_ROUTES.deadlines,
  T04_ROUTES.matters,
  T04_ROUTES.parties,
  T04_ROUTES.documents,
  T04_ROUTES.finance,
  T04_ROUTES.reports,
  T04_ROUTES.imports,
  T04_ROUTES.settings,
  T04_ROUTES.security,
  T04_ROUTES.reference,
  T04_ROUTES.operations,
  T04_ROUTES.search,
];

/**
 * Business modules that are strictly unbuilt (section 2.2). The shell
 * must not link to them and pretend they open a working screen.
 */
export const T04_FORBIDDEN_MODULE_ROUTES: readonly string[] = [
  '/proceedings',
  '/hearings',
  '/clients',
];

export const T04_COPY = {
  desktopNavLabel: 'التنقل الرئيسي',
  bottomNavLabel: 'التنقل السفلي',
  drawerLabel: 'قائمة التنقل',
  openDrawer: 'فتح القائمة',
  closeDrawer: 'إغلاق القائمة',
  signOut: 'تسجيل الخروج',
  emptyStateHeading: 'مكتب المحامي — لوحة المتابعة',
  emptyStateSecurityAction: 'مراجعة إعدادات الأمان',
  sessionExpired: 'انتهت الجلسة. يرجى تسجيل الدخول مرة أخرى.',
  offlineBanner: 'انقطع الاتصال بالإنترنت. التعديلات غير محفوظة',
  loadingLabel: 'جارٍ التحميل...',
  errorRetry: 'إعادة المحاولة',
} as const;

/** Contract section 7.1, authoritative Diwan manifest values. */
export const T04_MANIFEST = {
  path: T04_ROUTES.manifest,
  name: 'ديوان',
  shortName: 'ديوان',
  description: 'نظام إدارة مكاتب المحاماة',
  startUrl: '/',
  display: 'standalone',
  orientation: 'any',
  dir: 'rtl',
  lang: 'ar-EG',
  backgroundColor: '#102F2B',
  themeColor: '#102F2B',
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ],
} as const;

/**
 * Service-worker allowlist strictly matching public/sw.js STATIC_ALLOWLIST (R04-07).
 * Strictly limited to the 12 enumerated public static assets.
 */
export const T04_SW_EXACT_ALLOWED_PATHS: readonly string[] = [
  '/offline.html',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
  '/icons/favicon-16.png',
  '/icons/favicon.ico',
  '/fonts/noto-sans-arabic-400.woff2',
  '/fonts/noto-sans-arabic-latin.woff2',
];

export const T04_SW_ALLOWED_PATHS: readonly RegExp[] = [
  /^\/offline\.html$/,
  /^\/manifest\.webmanifest$/,
  /^\/icons\/icon\.svg$/,
  /^\/icons\/icon-192\.png$/,
  /^\/icons\/icon-512\.png$/,
  /^\/icons\/icon-maskable\.png$/,
  /^\/icons\/apple-touch-icon\.png$/,
  /^\/icons\/favicon-32\.png$/,
  /^\/icons\/favicon-16\.png$/,
  /^\/icons\/favicon\.ico$/,
  /^\/fonts\/noto-sans-arabic-400\.woff2$/,
  /^\/fonts\/noto-sans-arabic-latin\.woff2$/,
];

export const T04_SW_FORBIDDEN_PATHS: readonly RegExp[] = [
  /^\/$/,
  /^\/api\//,
  /^\/login(?:\/|$)/,
  /^\/verify(?:\/|$)/,
  /^\/settings(?:\/|$)/,
];
