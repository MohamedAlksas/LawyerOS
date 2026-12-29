import fs from 'node:fs';
import path from 'node:path';
import { formatCairoDateArabic, getCairoTodayDateString } from '@/lib/cairo-date';
import { formatEgpPiastres } from '@/lib/egp-money';
import {
  DOCUMENT_TYPE_AR,
  MATTER_STATUS_AR,
  PARTY_ROLE_AR,
  PAYMENT_METHOD_AR,
  TX_KIND_AR,
  TX_STATUS_AR,
} from './export-labels';
import type {
  AdministrativeReceiptReportData,
  AuthorizedReportData,
  ClientStatementReportData,
  HearingListReportData,
  MatterSummaryReportData,
  ReportMeta,
} from './export-types';
import { ExportValidationError } from './export-types';

let cachedFontCss: string | null = null;

function getRuntimeCwd(): string {
  return process['cwd']();
}

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function bdiLtr(value: unknown): string {
  const safe = escapeHtml(value);
  return safe ? `<bdi dir="ltr">${safe}</bdi>` : '—';
}

export function getEmbeddedArabicFontFaceCss(): string {
  if (cachedFontCss !== null) {
    return cachedFontCss;
  }

  const cwd = getRuntimeCwd();
  const arabicFontPath = path.resolve(cwd, 'public/fonts/noto-sans-arabic-400.woff2');
  const latinFontPath = path.resolve(cwd, 'public/fonts/noto-sans-arabic-latin.woff2');

  const blocks: string[] = [];
  if (fs.existsSync(arabicFontPath)) {
    const b64 = fs.readFileSync(arabicFontPath).toString('base64');
    blocks.push(`
@font-face {
  font-family: 'LawOfficeArabic';
  src: url(data:font/woff2;base64,${b64}) format('woff2');
  font-weight: 400 700;
  font-style: normal;
  font-display: block;
}`);
  }
  if (fs.existsSync(latinFontPath)) {
    const b64 = fs.readFileSync(latinFontPath).toString('base64');
    blocks.push(`
@font-face {
  font-family: 'LawOfficeArabic';
  src: url(data:font/woff2;base64,${b64}) format('woff2');
  font-weight: 400 700;
  font-style: normal;
  font-display: block;
  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF, U+FFFD;
}`);
  }

  cachedFontCss = blocks.join('\n');
  return cachedFontCss;
}

const PRINT_STYLES = `
@page {
  size: A4 portrait;
  margin: 15mm 12mm 18mm 12mm;
}
* {
  box-sizing: border-box;
}
html, body {
  margin: 0;
  padding: 0;
  direction: rtl;
  font-family: 'LawOfficeArabic', 'Noto Sans Arabic', 'Tahoma', sans-serif;
  color: #16181d;
  background: #ffffff;
  font-size: 11px;
  line-height: 1.55;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.report-header {
  border-bottom: 2px solid #1e3a5f;
  padding-bottom: 10px;
  margin-bottom: 14px;
}
.office-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.office-name {
  font-size: 16px;
  font-weight: 700;
  color: #1e3a5f;
  margin: 0 0 2px 0;
}
.office-sub {
  font-size: 10px;
  color: #4b5563;
  margin: 0;
}
.report-title-box {
  text-align: left;
}
.report-title {
  font-size: 15px;
  font-weight: 700;
  color: #111827;
  margin: 0 0 2px 0;
}
.meta-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-top: 10px;
  padding: 8px 10px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  font-size: 10px;
}
.meta-label {
  color: #64748b;
  display: block;
}
.meta-val {
  color: #0f172a;
  font-weight: 700;
  overflow-wrap: anywhere;
}
.section {
  margin-bottom: 14px;
}
.section-title {
  font-size: 13px;
  font-weight: 700;
  color: #1e3a5f;
  border-right: 3px solid #1e3a5f;
  padding-right: 8px;
  margin: 0 0 8px 0;
}
.cards-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}
.card {
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  padding: 8px 10px;
  background: #f8fafc;
}
.card-label {
  font-size: 10px;
  color: #475569;
  margin-bottom: 2px;
}
.card-value {
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
}
.notice-banner {
  border: 1px solid #d97706;
  background: #fffbeb;
  color: #92400e;
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 700;
  margin-bottom: 12px;
}
table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  margin-bottom: 10px;
}
thead {
  display: table-header-group;
}
tr, .avoid-break {
  break-inside: avoid;
  page-break-inside: avoid;
}
th, td {
  border: 1px solid #cbd5e1;
  padding: 5px 6px;
  text-align: right;
  vertical-align: top;
  overflow-wrap: anywhere;
  word-break: break-word;
}
th {
  background: #f1f5f9;
  color: #0f172a;
  font-weight: 700;
  font-size: 10px;
}
td {
  font-size: 10px;
}
.empty-box {
  border: 1px dashed #cbd5e1;
  padding: 12px;
  text-align: center;
  color: #64748b;
  border-radius: 6px;
}
.footer-note {
  margin-top: 14px;
  padding-top: 8px;
  border-top: 1px solid #e2e8f0;
  font-size: 9.5px;
  color: #64748b;
}
`;

function renderHeaderHtml(meta: ReportMeta): string {
  return `
  <header class="report-header avoid-break">
    <div class="office-row">
      <div>
        <h1 class="office-name">${escapeHtml(meta.office.officeName)}</h1>
        ${meta.office.address ? `<p class="office-sub">${escapeHtml(meta.office.address)}</p>` : ''}
        ${meta.office.contactLine ? `<p class="office-sub">${bdiLtr(meta.office.contactLine)}</p>` : ''}
      </div>
      <div class="report-title-box">
        <h2 class="report-title">${escapeHtml(meta.titleAr)}</h2>
      </div>
    </div>
    <div class="meta-grid">
      <div>
        <span class="meta-label">مُعد التقرير</span>
        <span class="meta-val">${escapeHtml(meta.generatedByName)}</span>
      </div>
      <div>
        <span class="meta-label">تاريخ ووقت الإنشاء</span>
        <span class="meta-val">${escapeHtml(meta.generatedAtArabic)}</span>
      </div>
      <div>
        <span class="meta-label">نطاق التقرير والفلاتر</span>
        <span class="meta-val">${escapeHtml(meta.filterSummary)}</span>
      </div>
    </div>
  </header>`;
}

function renderHearingListBody(data: HearingListReportData): string {
  if (data.rows.length === 0) {
    return `<div class="empty-box">لا توجد جلسات مطابقة لمعايير البحث المحددة.</div>`;
  }

  const rowsHtml = data.rows
    .map(
      (r, idx) => `
    <tr>
      <td>${idx + 1}</td>
      <td>${escapeHtml(r.hearingDateArabic)}<br><small>${bdiLtr(r.hearingDate)}</small></td>
      <td>${escapeHtml(r.hearingTimeDisplay)}</td>
      <td>${bdiLtr(r.matterFileCode)}<br>${escapeHtml(r.matterTitle)}</td>
      <td>${escapeHtml(r.clientNames)}</td>
      <td>${escapeHtml(r.courtName)}${r.circuitName ? `<br><small>${escapeHtml(r.circuitName)}</small>` : ''}</td>
      <td>${bdiLtr(r.caseNumberLabel)}</td>
      <td>${escapeHtml(r.paperLocationName ?? 'غير محدد')}</td>
      <td>${escapeHtml(r.resultSummary ?? r.purpose ?? r.status)}</td>
    </tr>`
    )
    .join('');

  const truncationBannerHtml = data.truncated
    ? `<div class="notice-banner avoid-break">تنبيه: تم عرض أول ${data.rows.length} جلسة فقط من إجمالي ${data.totalRowCount ?? data.rows.length} جلسة في ملف PDF؛ لتصدير جميع الجلسات استخدم صيغة CSV.</div>`
    : '';

  return `
  <section class="section">
    ${truncationBannerHtml}
    <h3 class="section-title">جدول الجلسات (${data.rows.length} جلسة)</h3>
    <table>
      <thead>
        <tr>
          <th style="width: 5%;">#</th>
          <th style="width: 13%;">التاريخ</th>
          <th style="width: 11%;">الوقت</th>
          <th style="width: 17%;">الملف / القضية</th>
          <th style="width: 13%;">الموكل</th>
          <th style="width: 13%;">المحكمة / الدائرة</th>
          <th style="width: 10%;">رقم القضية</th>
          <th style="width: 9%;">الملف الورقي</th>
          <th style="width: 9%;">المطلوب / النتيجة</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </section>`;
}

function renderMatterSummaryBody(data: MatterSummaryReportData): string {
  const m = data.matter;
  const partiesHtml = (m.parties ?? [])
    .map(
      (p) =>
        `<tr><td>${escapeHtml(p.partyName)}</td><td>${escapeHtml(PARTY_ROLE_AR[p.role] ?? p.role)}</td><td>${p.isPrimaryContact ? 'نعم' : 'لا'}</td></tr>`
    )
    .join('');

  const hearingsHtml = data.hearings
    .map(
      (h) =>
        `<tr><td>${escapeHtml(h.hearingDateArabic)}</td><td>${escapeHtml(h.hearingTimeDisplay)}</td><td>${escapeHtml(h.proceedingLabel)}</td><td>${escapeHtml(h.resultSummary ?? h.purpose ?? h.status)}</td></tr>`
    )
    .join('');

  const deadlinesHtml = data.deadlines
    .map(
      (d) =>
        `<tr><td>${escapeHtml(d.dueDateArabic)}</td><td>${escapeHtml(d.title)}</td><td>${escapeHtml(d.status)}</td></tr>`
    )
    .join('');

  const tasksHtml = data.tasks
    .map(
      (t) =>
        `<tr><td>${escapeHtml(t.dueDateArabic)}</td><td>${escapeHtml(t.title)}</td><td>${escapeHtml(t.priority)}</td><td>${escapeHtml(t.status)}</td></tr>`
    )
    .join('');

  const warningsHtml =
    data.truncationWarnings && data.truncationWarnings.length > 0
      ? `<div class="notice-banner avoid-break">${data.truncationWarnings.map((w) => escapeHtml(w)).join(' • ')}</div>`
      : '';

  const financeHtml = data.financeSummary
    ? `
    <section class="section avoid-break">
      <h3 class="section-title">الملخص المالي المنفصل</h3>
      <div class="cards-3">
        <div class="card">
          <div class="card-label">الأتعاب المستحقة</div>
          <div class="card-value">${bdiLtr(formatEgpPiastres(data.financeSummary.feesDuePiastres, { showZeroDecimals: true }))}</div>
        </div>
        <div class="card">
          <div class="card-label">مصاريف القضايا المستحقة</div>
          <div class="card-value">${bdiLtr(formatEgpPiastres(data.financeSummary.expensesDuePiastres, { showZeroDecimals: true }))}</div>
        </div>
        <div class="card">
          <div class="card-label">أموال / أمانات الموكل المتاحة</div>
          <div class="card-value">${bdiLtr(formatEgpPiastres(data.financeSummary.advanceAvailablePiastres, { showZeroDecimals: true }))}</div>
        </div>
      </div>
    </section>`
    : '';

  const documentsIncluded =
    (data as MatterSummaryReportData & { documentsIncluded?: boolean }).documentsIncluded !== false;

  return `
  ${warningsHtml}
  <section class="section avoid-break">
    <h3 class="section-title">بيانات الملف الأساسية</h3>
    <table>
      <tbody>
        <tr><th style="width: 22%;">كود الملف</th><td>${bdiLtr(m.fileCode)}</td><th style="width: 22%;">الحالة</th><td>${escapeHtml(MATTER_STATUS_AR[m.status] ?? m.status)}</td></tr>
        <tr><th>عنوان القضية</th><td colspan="3">${escapeHtml(m.title)}</td></tr>
        <tr><th>موقع الملف الورقي</th><td>${escapeHtml(m.paperLocationName ?? 'غير محدد')}</td><th>تاريخ الفتح</th><td>${m.openingDate ? escapeHtml(formatCairoDateArabic(m.openingDate)) : '—'}</td></tr>
      </tbody>
    </table>
  </section>
  ${
    partiesHtml
      ? `<section class="section"><h3 class="section-title">الأطراف</h3><table><thead><tr><th>الاسم</th><th>الصفة</th><th>الاتصال الأساسي</th></tr></thead><tbody>${partiesHtml}</tbody></table></section>`
      : ''
  }
  ${
    hearingsHtml
      ? `<section class="section"><h3 class="section-title">الجلسات (${data.hearings.length})</h3><table><thead><tr><th>التاريخ</th><th>الوقت</th><th>الإجراء / المحكمة</th><th>البيان / النتيجة</th></tr></thead><tbody>${hearingsHtml}</tbody></table></section>`
      : ''
  }
  ${
    deadlinesHtml
      ? `<section class="section"><h3 class="section-title">المواعيد القانونية (${data.deadlines.length})</h3><table><thead><tr><th>تاريخ الاستحقاق</th><th>البيان</th><th>الحالة</th></tr></thead><tbody>${deadlinesHtml}</tbody></table></section>`
      : ''
  }
  ${
    tasksHtml
      ? `<section class="section"><h3 class="section-title">المهام (${data.tasks.length})</h3><table><thead><tr><th>تاريخ الاستحقاق</th><th>المهمة</th><th>الأولوية</th><th>الحالة</th></tr></thead><tbody>${tasksHtml}</tbody></table></section>`
      : ''
  }
  ${financeHtml}
  <section class="section">
    <h3 class="section-title">${documentsIncluded ? `المستندات المرفقة (${data.documents.length})` : 'المستندات المرفقة'}</h3>
    ${
      !documentsIncluded
        ? '<div class="empty-box">تم استبعاد المستندات من هذا التقرير بناءً على خيارات التصدير.</div>'
        : data.documents.length === 0
          ? '<div class="empty-box">لا توجد مستندات مسجلة لهذا الملف.</div>'
          : `<table><thead><tr><th>العنوان</th><th>النوع</th><th>النسخة الحالية</th></tr></thead><tbody>${data.documents
              .map(
                (d) =>
                  `<tr><td>${escapeHtml(d.title)}</td><td>${escapeHtml(DOCUMENT_TYPE_AR[d.documentType] ?? d.documentType)}</td><td>${escapeHtml(d.currentVersion?.originalFilename ?? 'قيد الرفع')}</td></tr>`
              )
              .join('')}</tbody></table>`
    }
  </section>`;
}

function renderAdministrativeReceiptBody(data: AdministrativeReceiptReportData): string {
  const r = data.receipt;
  const issuedDateCairo = getCairoTodayDateString(new Date(r.issuedAt));
  return `
  <div class="notice-banner avoid-break">
    ${escapeHtml(r.administrativeNotice || 'إيصال سداد إداري — لا يُعد فاتورة ضريبية معتمدة.')}
  </div>
  ${
    r.isReversed
      ? `<div class="notice-banner avoid-break">تنبيه: تم عكس هذا القيد محاسبياً بتاريخ ${escapeHtml(r.reversalTransactionDate ?? '—')} — السبب: ${escapeHtml(r.reversalReason ?? '—')}</div>`
      : ''
  }
  ${
    r.refundCount > 0 && BigInt(r.refundedTotalPiastres || '0') > 0n
      ? `<div class="notice-banner avoid-break">تنبيه استرداد: تم رد مبلغ ${bdiLtr(formatEgpPiastres(r.refundedTotalPiastres, { showZeroDecimals: true }))} من هذا الإيصال (${r.refundCount} حركة رد).</div>`
      : ''
  }
  <section class="section avoid-break">
    <h3 class="section-title">بيانات الإيصال الإداري</h3>
    <table>
      <tbody>
        <tr><th style="width: 24%;">رقم الإيصال المتسلسل</th><td>${bdiLtr(r.receiptNumber)}</td><th style="width: 24%;">السنة</th><td>${bdiLtr(r.year)}</td></tr>
        <tr><th>اسم الدافع</th><td>${escapeHtml(r.payerName)}</td><th>طريقة السداد</th><td>${escapeHtml(PAYMENT_METHOD_AR[r.paymentMethod] ?? r.paymentMethod)}</td></tr>
        <tr><th>المبلغ المسدد</th><td><strong>${bdiLtr(formatEgpPiastres(r.amountPiastres, { showZeroDecimals: true }))}</strong></td><th>تاريخ الإصدار</th><td>${escapeHtml(formatCairoDateArabic(issuedDateCairo))}</td></tr>
        <tr><th>كود الملف</th><td>${bdiLtr(r.headerSnapshot.matterFileCode ?? '—')}</td><th>عنوان القضية</th><td>${escapeHtml(r.headerSnapshot.matterTitle ?? '—')}</td></tr>
      </tbody>
    </table>
  </section>`;
}

function renderClientStatementBody(data: ClientStatementReportData): string {
  const s = data.statement;
  const txRows = data.filteredTransactions
    .map(
      (tx) => `
    <tr>
      <td>${escapeHtml(formatCairoDateArabic(tx.transactionDate))}<br><small>${bdiLtr(tx.transactionDate)}</small></td>
      <td>${escapeHtml(TX_KIND_AR[tx.kind] ?? tx.kind)}</td>
      <td>${escapeHtml(tx.description)}</td>
      <td>${bdiLtr(tx.receiptNumber ?? tx.reference ?? '—')}</td>
      <td>${bdiLtr(formatEgpPiastres(tx.scopedAmountPiastres ?? tx.totalAmountPiastres, { showZeroDecimals: true }))}</td>
      <td>${tx.isReversed ? 'معكوس' : escapeHtml(TX_STATUS_AR[tx.status] ?? tx.status)}</td>
    </tr>`
    )
    .join('');

  return `
  <section class="section avoid-break">
    <h3 class="section-title">الأرصدة المعتمدة (الأتعاب والمصاريف وأموال الموكل منفصلة)</h3>
    <div class="cards-3">
      <div class="card">
        <div class="card-label">الأتعاب المستحقة (متبقي)</div>
        <div class="card-value">${bdiLtr(formatEgpPiastres(s.feesDuePiastres, { showZeroDecimals: true }))}</div>
        <small>المفروض: ${bdiLtr(formatEgpPiastres(s.feesChargedPiastres, { showZeroDecimals: true }))} | المحصل: ${bdiLtr(formatEgpPiastres(s.feesCollectedPiastres, { showZeroDecimals: true }))}</small>
      </div>
      <div class="card">
        <div class="card-label">مصاريف القضايا المستحقة</div>
        <div class="card-value">${bdiLtr(formatEgpPiastres(s.expensesDuePiastres, { showZeroDecimals: true }))}</div>
        <small>المسترد: ${bdiLtr(formatEgpPiastres(s.expensesReimbursedPiastres, { showZeroDecimals: true }))}</small>
      </div>
      <div class="card">
        <div class="card-label">رصيد أمانات الموكل المتاح</div>
        <div class="card-value">${bdiLtr(formatEgpPiastres(s.advanceAvailablePiastres, { showZeroDecimals: true }))}</div>
        <small>المستلم: ${bdiLtr(formatEgpPiastres(s.advancesReceivedPiastres, { showZeroDecimals: true }))}</small>
      </div>
    </div>
  </section>
  ${
    data.dateFrom || data.dateTo
      ? `<div class="notice-banner avoid-break">يعرض الجدول أدناه الحركات ضمن الفترة المحددة فقط (${escapeHtml(data.dateFrom ?? 'البداية')} إلى ${escapeHtml(data.dateTo ?? 'الآن')})، بينما تظل الأرصدة أعلاه إجمالية ومطابقة لدفتر الحسابات.</div>`
      : ''
  }
  <section class="section">
    <h3 class="section-title">سجل المعاملات (${data.filteredTransactions.length} حركة)</h3>
    ${
      data.filteredTransactions.length === 0
        ? '<div class="empty-box">لا توجد معاملات مالية ضمن هذا النطاق.</div>'
        : `<table><thead><tr><th style="width: 16%;">التاريخ</th><th style="width: 14%;">النوع</th><th style="width: 30%;">البيان</th><th style="width: 14%;">الإيصال / المرجع</th><th style="width: 16%;">المبلغ</th><th style="width: 10%;">الحالة</th></tr></thead><tbody>${txRows}</tbody></table>`
    }
  </section>`;
}

export function renderPrintHtmlDocument(data: AuthorizedReportData): string {
  const fontCss = getEmbeddedArabicFontFaceCss();
  let bodyContent = '';

  if (data.kind === 'HEARING_LIST') {
    bodyContent = renderHearingListBody(data);
  } else if (data.kind === 'MATTER_SUMMARY') {
    bodyContent = renderMatterSummaryBody(data);
  } else if (data.kind === 'ADMINISTRATIVE_RECEIPT') {
    bodyContent = renderAdministrativeReceiptBody(data);
  } else if (data.kind === 'CLIENT_STATEMENT') {
    bodyContent = renderClientStatementBody(data);
  } else {
    throw new ExportValidationError('لا يمكن تحويل أرشيف ZIP مباشرة إلى قالب PDF.');
  }

  return `<!DOCTYPE html>
<html lang="ar-EG" dir="rtl">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(data.meta.titleAr)}</title>
  <style>${fontCss}\n${PRINT_STYLES}</style>
</head>
<body>
  ${renderHeaderHtml(data.meta)}
  <main>
    ${bodyContent}
  </main>
  <footer class="footer-note">
    مستند صادر آلياً من نظام إدارة مكتب المحاماة — للاستخدام الداخلي والمحاسبي الإداري فقط.
  </footer>
</body>
</html>`;
}

export { renderCourtRollPrintHtml } from './court-roll-template';