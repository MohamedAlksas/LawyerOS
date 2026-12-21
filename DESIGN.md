# LawOffice OS — Interface design reference

Version: Diwan 2.0 visual and interaction system (owner-approved prototype `Diwan-2.html`, SHA-256 `321e2707ba1ec7925ef22c83a57f86824c00a7935f47f4ba6db9d1cd46087976`, continuing `feature/diwan-ui` / PR #38), preserving all established LawOffice OS product rules, Arabic RTL/Cairo locale behavior, privacy boundaries, and accessibility baselines.

## Experience direction

The interface is a daily working tool for an Egyptian lawyer working alone. Success means the project owner's father can identify his hearings, find the file, and record what happened without learning a complicated system. The usage mode is `Operate`: clarity, readability, and familiar controls take priority over display. No marketing page, courthouse photography, phone emulator, demo reset button, or static prototype fixtures are shipped. The Diwan visual system uses «ديوان» and «لإدارة مكتب المحاماة» as the visible design identity while keeping canonical LawOffice OS identifiers, `manifest.webmanifest`, `public/sw.js` (8-path static allowlist), and `theme-color: #14566B` unchanged for PWA and release compatibility.

The core concept is the office agenda and case file: the first screen starts with due work, and the matter file brings the information together. This borrows a familiar information order, rather than imitating paper through textures or decoration.

## Language and direction

- The application document uses `lang="ar-EG"` and `dir="rtl"` throughout. The interface uses clear, approachable Arabic, with literal labels such as "تسجيل نتيجة الجلسة" (record hearing result), "حفظ" (save), "المطلوب قبل الجلسة" (required before the hearing), and "فلوس معانا للموكل" (client money held by us), with the financial term explained. Do not expose table names or database errors.
- Arabic names and text follow natural RTL flow. Phone numbers, email addresses, links, the file code `LO-2026-001`, and mixed numbers belong in `bdi`; a number/year group has explicit `ltr` direction. Do not reverse the text itself or add arbitrary spaces to repair direction.
- Use one consistent number format for display, accepting both `٠١٢٣٤٥٦٧٨٩` and `0123456789` on input. The currency label is "ج.م"; pound amounts have at most two decimal places, giving precision of one piastre. Court case and power-of-attorney numbers are reference text, not numeric values that lose leading zeros.
- All displayed dates follow `Africa/Cairo`, and a date without a time stays date-only. For example, display "الثلاثاء، 10 نوفمبر 2026" (Tuesday, 10 November 2026) instead of an ambiguous numeric date. An unknown optional hearing time displays "الساعة غير محددة" (time not specified); never insert 9 a.m. independently.
- Search filters use a normalized search copy of digits and some letter variants, while preserving the name exactly as entered. Never merge people automatically because their names resemble one another.

## Diwan 2.0 visual system

All visual tokens are implemented as shared CSS custom properties (`--diwan-*` and Diwan 2.0 aliases `--bg`, `--ink`, `--mut`, `--pine`, `--rail`, `--line`, `--soft`, `--gold`, `--rad`, `--ease`) in `src/app/globals.css` at the document root so portals, native dialogs, and public pages share the same theme.

| Element | Value / rule |
|---|---|
| Application font | Locally hosted `Noto Sans Arabic` with its license, falling back to `Tahoma, Arial, sans-serif` |
| Base text | `1rem`, line height `1.65`; input text no smaller than `1rem` |
| Sizes | `0.875rem` minimum supporting text (including mobile bottom-nav labels), `1rem` base, `1.125rem` group heading, `1.67rem` desktop / `1.32rem` mobile page heading |
| Page / content | `#F5F6F2` canvas / `#FFFFFF` working surfaces |
| Text / secondary text | `#162E2A` ink / `#586E68` secondary text |
| Dividers / input borders | `#DFE6DF` subtle dividers / `#D7E0D9` control borders / `#74877E` high-contrast input borders |
| Navigation rail & drawer | Deep pine `#102F2B`, `#28564C` active highlight (sliding FLIP indicator), `#DCE9E4` nav text, `#A3BFB5` inactive icons, `#EFCE89` / `#FFDB91` gold mark & active icon |
| Primary action | `#15594B` (`#0D473B` hover), with white text; soft tint `#E9F3ED` |
| Featured hearing card | `#154D43` surface, `#F2F8F4` text, `#F7DDA4` primary result button (`#183D34` text), and decorative `#E4C789` court elevation line art (`aria-hidden="true"`, hidden in print) |
| Semantic status pairs | Positive `#145C4A` on `#E4F1EA`; review `#944224` on `#FFF0E8`; pending `#895613` on `#FFF1DA`; overdue task `#694C8C` on `#F1EDFA`; danger `#A83828` on `#FCECE8` (always paired with text and icon) |
| Focus indication | Instant visible `3px` outline: `#B67A21` on light surfaces (global `:focus-visible` rule, `outline-offset: 2px`), `#EFCE89` on the hero card, and `#FFDB91` on dark pine surfaces; no `box-shadow`/`outline` transitions suppressing initial keyboard feedback |
| Spacing | Steps of `4, 8, 12, 16, 20, 24, 32px`; clear separation between form groups |
| Corners and shadow | `16px` panel corners, `9–12px` control corners, light shadow for floating menus/dialogs only |
| Touch | Actual target area of at least `44×44px` for interactive buttons, links, tabs, pins, task checks, and controls |
| Motion | Smooth, visible, fast composited motion with `cubic-bezier(.16, 1, .3, 1)`: `280ms` page arrival (route change only), `240ms` direction-aware slide, `260ms` sliding rail/tab indicator (WAAPI FLIP), `180ms` filter feedback, `390ms` bounded clip-path matter header reveal, `290ms` desktop dialog entry, `310ms` mobile bottom-sheet rise, `190ms` backdrop, `155–160ms` exit, `150–180ms` press/hover, `320ms` SVG check stroke, `340ms` progress scaleX update, `220ms` toast. Disabled in `@media print`; both the live Settings toggle (`data-diwan-reduced-motion="true"`) and OS `@media (prefers-reduced-motion: reduce)` (`0.01ms !important`, placed after the attribute rule) immediately suppress spatial movement. |
| Privacy masking | In-memory actor-scoped amount masking toggle (`إخفاء المبالغ`, renders `•••• ج.م` in visible summaries on `/`, `/matters/[id]`, `/finance`). Strictly presentational — never substitutes for authorization, never alters inputs or ledger math. Finance, Reports, and Home print views display an explicit warning when masking is active and an output exposes unmasked authorized amounts. |

Measure contrast during implementation against WCAG AA; color names or visual inspection alone do not establish compliance. State must not rely on color alone. An unfamiliar icon has a text label, and a dangerous operation cannot rely on a tooltip for explanation.

## Page structure

**Desktop (`>= 1031px`):** a fixed full-height deep pine right-hand navigation rail scaled by `--diwan-rail-w` (`clamp(228px, 14.25rem, 360px)` at `>= 1231px`, `clamp(200px, 12.5rem, 300px)` at `1031–1230px` so labels stay unclipped at `200%` text scaling) with the gold Diwan mark, **8 shared OWNER destinations** (`الرئيسية`, `الأجندة`, `القضايا`, `الأشخاص والجهات`, `المستندات` | divider | `الحسابات`, `التقارير`, `الإعدادات`) and a real user profile footer + logout confirm modal (`MAINTAINER` sees only `الرئيسية` and `حالة التشغيل`). The white top bar (`min-h-[75px]`) holds the `Ctrl+K` quick-search bar, OWNER-only privacy eye toggle, notifications bell, and `+ إضافة جديدة` button opening the 2-column 8-action quick-add modal (contextual `إضافة للملف` inside `/matters/[id]`). On `/`, OWNER sees the Diwan 2.0 daily overview (greeting, live Cairo date, court-mode and print-today actions, single truthful featured hearing hero, urgent items, remaining/untimed hearings + tomorrow prep footer, interactive today tasks with progress bar, pinned/recent office files tabs, 5-line finance summary, and sanitized recent activity); `MAINTAINER` keeps a restricted health/operations home with zero client data. `/today` remains the deeper workspace with full stale-date rollover safeguards.

**Tablet (`740–1030px`) & Mobile (`<= 739px`):** At `<= 1030px`, the rail collapses into a modal pine drawer (`#102F2B`, containing all destinations, sub-links, live privacy/motion toggles, and logout) paired with a fixed bottom navigation bar (`OWNER`: exact **5 controls** `الرئيسية`, `الأجندة`, central `إضافة`, `القضايا`, `المزيد`; `MAINTAINER`: `الرئيسية`, `التشغيل`, `المزيد`). Short landscape viewports (`@media (max-height: 500px)`) switch header and bottom nav to `static` positioning to preserve usable height. At `740–1030px` the header is white (`min-h-[65px]`); at `<= 739px` it is deep pine (`#102F2B`, `min-h-[62px]`) with `flex-wrap`, non-shrinking single-line `ديوان` wordmark, drawer trigger, search, privacy eye, and notifications bell so `200%` text scaling never overlaps icons. All bottom-nav labels remain `>= 14px` at `100%` with `>= 44×44px` touch targets. On `/matters`, advanced filters collapse behind an accessible disclosure toggle on narrow mobile screens while keeping search, count, active-filter summary, and first results visible. On `/matters/[id]`, normal entry defaults to `نظرة عامة` with exact **8 tabs** (`نظرة عامة`, `الأطراف`, `القيود القضائية`, `الجلسات والقرارات`, `المستندات والتوكيلات`, `المهام والمواعيد`, `الحسابات`, `سجل النشاط`) and a compact `<select>` tab switcher on `<= 739px`. On `/agenda`, a shared 5-tab bar (`النهارده`, `الجلسات`, `المواعيد القانونية`, `المهام`, `التقويم`) links the agenda workspace; `?view=month` renders a 2-column Saturday-first interactive calendar with unambiguous weekday headers (`سبت`, `أحد`, `اثن`, `ثلاث`, `أرب`, `خميس`, `جمعة`) and truthful event dots from the returned exact-month range; `?court=1` activates Court Mode focus cards. Tables reduce columns on narrow viewports in favor of readable rows and a clear details action. Names, case numbers, and hearing details must not be truncated without a way to read the full text.

Quick actions use "نتيجة جلسة" (hearing result), "رفع مستند" (upload document), "تسجيل دفعة" (record payment), and "مهمة جديدة" (new task). They appear inside the matter with its details preselected, or from the home screen with matter selection first. Use one primary action per context, keeping delete/cancel away from save.

## States and interaction

- **Loading:** use a skeleton matching the content structure; do not show a zero balance or "مافيش جلسات" (no hearings) before the request completes.
- **Empty:** show "لسه مافيش ملفات. أضف أول ملف شغل" (no files yet; add your first matter) with a clear action. Empty filtered results offer "غيّر الفلاتر" (change the filters), rather than encouraging accidental creation of new data.
- **Saving:** the button shows "جارٍ الحفظ" (saving) and prevents duplicate submission; final confirmation appears only after the server responds. A lost connection after submission shows "بنتأكد إذا العملية اتسجلت" (checking whether the operation was recorded) and queries with the same operation key. Pressing again must not create another hearing or receipt.
- **Error:** provide a summary above the form and a message beside each field, moving focus to the first error. Valid entries remain in page memory for the duration of the session. They are not automatically stored in `localStorage` or `IndexedDB`.
- **Disconnected:** a persistent banner says "النت مقطوع. التعديلات مش محفوظة" (connection lost; changes are not saved). The MVP requires connectivity, and PWA means home-screen installation; do not promise synchronization, document access, or a confidential agenda without a connection. An open page may remain visible in memory until closed; this is not a supported offline mode.
- **Edit conflict:** show "البيانات اتعدلت من شاشة تانية" (the data was changed from another screen), compare the newer version, and allow the edit to be reapplied. Do not silently overwrite the newer data.
- **Permission/session expiry:** show a clear login screen, then return to the requested page. Check a sensitive operation's status before resubmitting it. Locking the view clears sensitive data from the screen and requires reauthentication.
- **Archiving:** explain the effects and prevent hiding a future hearing or an open confirmed legal deadline; explicitly resolve the appointment first. Only receivables and noncritical tasks may continue with a reason and ongoing visibility in their reports. Posted financial operations offer "عكس العملية" (reverse operation) with a reason; there is no edit-value action for a posted entry.

## Accessibility and reading

Use semantic HTML and actual labels, Tab order matching reading order, visible focus, Escape to close the appropriate layer, and return focus to the control that opened it. The date picker allows typing and keyboard dismissal, and every day has a readable accessible name. A dialog traps focus without obstructing screen-reader use. Saving and error updates are announced to screen readers without excessive interruptions.

Test `200%` text zoom and `320px` as an additional reflow check: no loss of save actions or field readability. Horizontal scrolling is limited to tables that genuinely need it, inside a clearly identified region. PDF viewing permits an authorized download of the original when preview is unsupported.

## Verification required before interface acceptance

Review the implementation through screenshots and actual interaction at `390/768/1440px`, including empty, long-text, error, and network-failure states. Test keyboard use and text zoom, rather than relying on a desktop screenshot alone. Use Egyptian synthetic data labeled "بيانات تجريبية" (test data); never use actual client names or real national ID numbers in tests.

Initial trial targets with the project owner's father: identify the next hearing within 15 seconds, find a document within 30 seconds, and record a simple hearing result in roughly one minute after becoming familiar with the interface. These are product trial targets, not achieved measurements. If an operation requires continual explanation, revisit screen order and wording before adding features.
