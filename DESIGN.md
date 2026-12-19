# LawOffice OS — Interface design reference

Version: Diwan v1 visual system (approved design alignment on `feature/diwan-ui`), preserving all established LawOffice OS product rules, Arabic RTL/Cairo locale behavior, and accessibility baselines.

## Experience direction

The interface is a daily working tool for an Egyptian lawyer working alone. Success means the project owner's father can identify his hearings, find the file, and record what happened without learning a complicated system. The usage mode is `Operate`: clarity, readability, and familiar controls take priority over display. A marketing page, courthouse photography, entrance effects, or large statistics competing with today's hearings are not required. The Diwan visual system uses «ديوان» and «لإدارة مكتب المحاماة» as the visible design identity while keeping canonical LawOffice OS identifiers, `manifest.webmanifest`, and `theme-color: #14566B` unchanged for PWA and release compatibility.

The core concept is the office agenda and case file: the first screen starts with due work, and the matter file brings the information together. This borrows a familiar information order, rather than imitating paper through textures or decoration.

## Language and direction

- The application document uses `lang="ar-EG"` and `dir="rtl"` throughout. The interface uses clear, approachable Arabic, with literal labels such as "تسجيل نتيجة الجلسة" (record hearing result), "حفظ" (save), "المطلوب قبل الجلسة" (required before the hearing), and "فلوس معانا للموكل" (client money held by us), with the financial term explained. Do not expose table names or database errors.
- Arabic names and text follow natural RTL flow. Phone numbers, email addresses, links, the file code `LO-2026-001`, and mixed numbers belong in `bdi`; a number/year group has explicit `ltr` direction. Do not reverse the text itself or add arbitrary spaces to repair direction.
- Use one consistent number format for display, accepting both `٠١٢٣٤٥٦٧٨٩` and `0123456789` on input. The currency label is "ج.م"; pound amounts have at most two decimal places, giving precision of one piastre. Court case and power-of-attorney numbers are reference text, not numeric values that lose leading zeros.
- All displayed dates follow `Africa/Cairo`, and a date without a time stays date-only. For example, display "الثلاثاء، 10 نوفمبر 2026" (Tuesday, 10 November 2026) instead of an ambiguous numeric date. An unknown optional hearing time displays "الساعة غير محددة" (time not specified); never insert 9 a.m. independently.
- Search filters use a normalized search copy of digits and some letter variants, while preserving the name exactly as entered. Never merge people automatically because their names resemble one another.

## Diwan v1 visual system

All visual tokens are implemented as shared CSS custom properties (`--diwan-*` and semantic variables) in `src/app/globals.css` at the document root so portals, native dialogs, and public pages share the same theme.

| Element | Value / rule |
|---|---|
| Application font | Locally hosted `Noto Sans Arabic` with its license, falling back to `Tahoma, Arial, sans-serif` |
| Base text | `1rem`, line height `1.65`; input text no smaller than `1rem` |
| Sizes | `0.875rem` minimum supporting text, `1rem` base, `1.125rem` group heading, `1.8rem` desktop / `1.44rem` mobile page heading |
| Page / content | `#F7F8F5` canvas / `#FFFFFF` working surfaces |
| Text / secondary text | `#182E2A` ink / `#586B65` secondary text |
| Dividers / input borders | `#E1E5DF` subtle dividers / `#74877E` input borders |
| Navigation rail & drawer | Deep pine `#102F2B`, `#25554B` active row, `#D4E3DD` nav text, `#A2BDB2` group headers, `#EACA88` gold mark & accent |
| Primary action | `#15594B` (`#0E4338` hover), with white text |
| Featured hearing card | `#174C41` surface, `#E6F0E9` text, `#FFE6B1` primary result button (`#203D34` text), and decorative `#E6CB8E` court elevation line art (`aria-hidden="true"`, hidden in print) |
| Semantic status pairs | Positive `#206452` on `#E8F2ED`; review `#944224` on `#FFF0E8`; pending `#805C24` on `#FBF3DF`; danger `#A4262C` on `#FFF4F4` (always paired with text and icon) |
| Focus indication | Visible `2px` ring: `#15594B` on light surfaces and `#FFE6B1` on dark pine surfaces |
| Spacing | Steps of `4, 8, 12, 16, 20, 24, 32px`; clear separation between form groups |
| Corners and shadow | `15px` panel corners, `9px` control corners, light shadow for floating menus only |
| Touch | Actual target area of at least `44×44px` for interactive buttons, links, and controls |
| Motion | `160ms` feedback only, respecting `prefers-reduced-motion` (`0ms` / `0.01ms`) |

Measure contrast during implementation against WCAG AA; color names or visual inspection alone do not establish compliance. State must not rely on color alone. An unfamiliar icon has a text label, and a dangerous operation cannot rely on a tooltip for explanation.

## Page structure

**Desktop 1440px:** a fixed full-height deep pine right-hand navigation rail `232px` wide (`#102F2B`) with the gold Diwan mark, a clean white top bar (`#FFFFFF`, `#E1E5DF` border) for quick search (`Ctrl+K`), quick-add, notifications, and identity badge, and content using the remaining space. On `/today`, the operational workspace uses a two-column layout: a compact header, consolidated non-duplicate conflict/summary alert bar, a right working column (~68.5%) showing at most one truthful upcoming featured hearing (only when the loaded Cairo date matches current Cairo date and an upcoming timed hearing can be ranked, rendered once), remaining/untimed hearings, and legal deadlines; and a left supporting column (~31.5%, `315px` minimum) with a Saturday-first month navigator (zero fabricated event dots), due/overdue/undated tasks, and the weekly summary.

**Tablet 768px & Mobile 390px:** a compact deep pine header (`#102F2B`) with drawer toggle, gold Diwan mark + «ديوان», quick-add bottom sheet (`< 640px`, modal on `>= 640px`, separating direct creation from file/hearing navigation), notifications, and compact identity badge. Navigation uses the modal pine drawer (`#102F2B`) on tablet/mobile and a fixed white bottom navigation bar on mobile (`< 640px`) with `#15594B` on `#E8F2ED` active pill, `0.875rem` labels, and `44×44px` targets. On `/matters`, advanced filters collapse behind an accessible disclosure toggle on narrow mobile screens while keeping search, count, active-filter summary, and first results visible. Tables reduce columns on narrow viewports in favor of readable rows and a clear details action. Names, case numbers, and hearing details must not be truncated without a way to read the full text.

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
