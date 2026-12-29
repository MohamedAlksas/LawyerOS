import {
  COURT_ROLL_COLUMNS,
  COURT_ROLL_PAGE_CSS,
  COURT_ROLL_SHEET_CSS,
  flattenDayGroupRows,
  formatCourtRollPartyLabel,
  getProceedingInstanceTagAr,
} from './court-roll-shared';
import type {
  CourtRollDataDTO,
  CourtRollPartyCapacityDTO,
  CourtRollRowDTO,
} from './court-roll-types';
import { ExportValidationError } from './export-types';
import { escapeHtml, getEmbeddedArabicFontFaceCss } from './print-templates';

function renderPartyListHtml(parties: CourtRollPartyCapacityDTO[]): string {
  if (parties.length === 0) return '';
  if (parties.length === 1) {
    return escapeHtml(formatCourtRollPartyLabel(parties[0]));
  }
  const items = parties
    .map(
      (party) =>
        `<li class="court-roll-party-item">${escapeHtml(formatCourtRollPartyLabel(party))}</li>`
    )
    .join('');
  return `<ul class="court-roll-party-list">${items}</ul>`;
}

function renderRowHtml(row: CourtRollRowDTO): string {
  const instanceTag = getProceedingInstanceTagAr(row.proceedingInstance);
  const caseQualifiers = [row.registerType?.trim() || '', instanceTag || '']
    .filter(Boolean)
    .join(' — ');
  const prevPrimary = row.previousHearing.displayTextAr?.trim() || '';
  const prevNote =
    prevPrimary && row.previousHearing.notesAr?.trim()
      ? row.previousHearing.notesAr.trim()
      : '';

  return `<tr class="court-roll-row">
  <td class="court-roll-seq">${escapeHtml(row.dailySequenceArabic)}</td>
  <td>${escapeHtml(row.courtName)}${row.circuit ? `<span class="court-roll-sub">${escapeHtml(row.circuit)}</span>` : ''}</td>
  <td class="court-roll-case-cell"><bdi dir="ltr" class="court-roll-ref">${escapeHtml(row.caseNumberLabel)}</bdi>${caseQualifiers ? `<span class="court-roll-sub">${escapeHtml(caseQualifiers)}</span>` : ''}</td>
  <td>${renderPartyListHtml(row.clients)}</td>
  <td>${renderPartyListHtml(row.opponents)}</td>
  <td>${escapeHtml(prevPrimary)}${prevNote ? `<span class="court-roll-sub">${escapeHtml(prevNote)}</span>` : ''}</td>
  <td class="court-roll-blank-cell"></td>
  <td class="court-roll-blank-cell"></td>
</tr>`;
}

export function renderCourtRollPrintHtml(data: CourtRollDataDTO): string {
  if (data.exceedsLimit) {
    throw new ExportValidationError(
      data.limitResolution?.messageAr ||
        'يتجاوز عدد الجلسات الحد الأقصى للطباعة المباشرة. يرجى تقسيم الفترة أو اختيار محكمة واحدة.'
    );
  }

  const fontCss = getEmbeddedArabicFontFaceCss();
  const addressPart = data.officeHeading.address?.trim() || '';
  const contactPart = data.officeHeading.contactLine?.trim() || '';
  const contactPartsHtml = [
    addressPart ? escapeHtml(addressPart) : '',
    contactPart ? `<bdi dir="ltr">${escapeHtml(contactPart)}</bdi>` : '',
  ]
    .filter(Boolean)
    .join(' • ');

  const colgroupHtml = COURT_ROLL_COLUMNS.map(
    (col) => `<col style="width: ${col.width};" />`
  ).join('');
  const theadHtml = COURT_ROLL_COLUMNS.map(
    (col) => `<th scope="col">${escapeHtml(col.label)}</th>`
  ).join('');

  const bodiesHtml = data.dayGroups
    .map((dayGroup) => {
      const rows = flattenDayGroupRows(dayGroup);
      if (rows.length === 0) return '';
      const dividerRowHtml = `<tr class="court-roll-day-divider"><td colspan="${COURT_ROLL_COLUMNS.length}">${escapeHtml(dayGroup.hearingDateArabic)}</td></tr>`;
      const leadBodyHtml = `<tbody class="court-roll-day-lead">${dividerRowHtml}${renderRowHtml(rows[0])}</tbody>`;
      if (rows.length === 1) {
        return leadBodyHtml;
      }
      const restRowsHtml = rows.slice(1).map(renderRowHtml).join('');
      return `${leadBodyHtml}<tbody class="court-roll-day-rest">${restRowsHtml}</tbody>`;
    })
    .join('\n');

  const contactLineHtml = contactPartsHtml
    ? `<p class="court-roll-contact">${contactPartsHtml}</p>`
    : '';
  const lawyerLineHtml = data.officeHeading.lawyerName
    ? `<p class="court-roll-lawyer">${escapeHtml(data.officeHeading.lawyerName)}</p>`
    : '';
  const courtFilterHtml = data.filters.courtName
    ? `<p class="court-roll-court-filter">المحكمة: ${escapeHtml(data.filters.courtName)}</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="ar-EG" dir="rtl">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(data.periodTitleAr)}</title>
  <style>${fontCss}
html, body {
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #000000;
  direction: rtl;
}
* {
  box-sizing: border-box;
}
${COURT_ROLL_PAGE_CSS}
${COURT_ROLL_SHEET_CSS}</style>
</head>
<body>
  <section class="court-roll-sheet" lang="ar-EG" dir="rtl">
    <header class="court-roll-header">
      <h1 class="court-roll-office">${escapeHtml(data.officeHeading.officeName)}</h1>
      ${lawyerLineHtml}
      ${contactLineHtml}
      <p class="court-roll-period">${escapeHtml(data.periodTitleAr)}</p>
      ${courtFilterHtml}
    </header>
    <table class="court-roll-table">
      <caption class="court-roll-sr-only">${escapeHtml(data.periodTitleAr)}</caption>
      <colgroup>${colgroupHtml}</colgroup>
      <thead>
        <tr>${theadHtml}</tr>
      </thead>
      ${bodiesHtml}
    </table>
  </section>
</body>
</html>`;
}