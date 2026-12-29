import type { ProceedingInstance, ProceedingLegalCapacity } from '@prisma/client';
import type {
  CourtRollDayGroupDTO,
  CourtRollPartyCapacityDTO,
  CourtRollRowDTO,
} from './court-roll-types';

export const COURT_ROLL_PAGE_MARGIN = {
  top: '12mm',
  right: '10mm',
  bottom: '12mm',
  left: '10mm',
} as const;

export const COURT_ROLL_COLUMNS = [
  { key: 'seq', label: 'م', width: '4%' },
  { key: 'court', label: 'المحكمة', width: '11%' },
  { key: 'caseNumber', label: 'رقم الدعوى', width: '12%' },
  { key: 'clients', label: 'اسم الموكل وصفته', width: '17%' },
  { key: 'opponents', label: 'الخصم وصفته', width: '17%' },
  { key: 'previousHearing', label: 'الجلسة السابقة', width: '13%' },
  { key: 'roll', label: 'رول', width: '7%' },
  { key: 'decision', label: 'القرار', width: '19%' },
] as const;

export type CourtRollColumnKey = (typeof COURT_ROLL_COLUMNS)[number]['key'];

export const COURT_ROLL_ROW_TEXT_WARN_CHARS = 1500;

const LEGAL_CAPACITY_LABELS_AR: Record<ProceedingLegalCapacity, string> = {
  PLAINTIFF: 'مدعي',
  DEFENDANT: 'مدعى عليه',
  APPELLANT: 'مستأنف',
  APPELLEE: 'مستأنف ضده',
  INTERVENOR: 'متدخل',
  OTHER: 'صفة أخرى',
};

export function formatCourtRollPartyLabel(party: CourtRollPartyCapacityDTO): string {
  const name = party.name.trim();
  const explicitCapacity = party.capacityText?.trim();
  if (explicitCapacity) {
    return `${name} — ${explicitCapacity}`;
  }
  if (party.legalCapacity) {
    const mapped = LEGAL_CAPACITY_LABELS_AR[party.legalCapacity];
    if (mapped) {
      return `${name} — ${mapped}`;
    }
  }
  return name;
}

export function getProceedingInstanceTagAr(instance: ProceedingInstance): string | null {
  if (instance === 'APPEAL') return 'استئناف';
  if (instance === 'CASSATION') return 'نقض';
  return null;
}

export function flattenDayGroupRows(dayGroup: CourtRollDayGroupDTO): CourtRollRowDTO[] {
  const rows: CourtRollRowDTO[] = [];
  for (const courtGroup of dayGroup.courtGroups) {
    for (const row of courtGroup.rows) {
      rows.push(row);
    }
  }
  return rows;
}

export function getCourtRollRowOversizedWarning(row: CourtRollRowDTO): string | null {
  const instanceTag = getProceedingInstanceTagAr(row.proceedingInstance) ?? '';
  const prevPrimary = row.previousHearing.displayTextAr ?? '';
  const prevNote = prevPrimary && row.previousHearing.notesAr ? row.previousHearing.notesAr : '';
  const combinedLength = [
    row.dailySequenceArabic,
    row.courtName,
    row.circuit ?? '',
    row.caseNumberLabel,
    row.registerType ?? '',
    instanceTag,
    ...row.clients.map(formatCourtRollPartyLabel),
    ...row.opponents.map(formatCourtRollPartyLabel),
    prevPrimary,
    prevNote,
  ].reduce((sum, part) => sum + part.length, 0);

  if (combinedLength > COURT_ROLL_ROW_TEXT_WARN_CHARS) {
    return `طول بيانات هذه الجلسة كبير (${combinedLength} حرفاً) وقد يشغل مساحة كبيرة أو صفحة كاملة عند الطباعة؛ يُنصح بمراجعة المعاينة قبل الطباعة.`;
  }
  return null;
}

export const COURT_ROLL_PAGE_CSS = `
@page {
  size: A4 portrait;
  margin: ${COURT_ROLL_PAGE_MARGIN.top} ${COURT_ROLL_PAGE_MARGIN.right} ${COURT_ROLL_PAGE_MARGIN.bottom} ${COURT_ROLL_PAGE_MARGIN.left};
}
`;

export const COURT_ROLL_SHEET_CSS = `
.court-roll-sheet {
  direction: rtl;
  width: 100%;
  background: #ffffff;
  color: #000000;
  font-family: 'LawOfficeArabic', 'Noto Sans Arabic', Tahoma, Arial, sans-serif;
  font-size: 8.5pt;
  line-height: 1.45;
  box-shadow: none;
  text-shadow: none;
  box-sizing: border-box;
}
.court-roll-sheet *,
.court-roll-sheet *::before,
.court-roll-sheet *::after {
  box-sizing: border-box;
  box-shadow: none;
  text-shadow: none;
  animation: none;
  transition: none;
}
.court-roll-sheet .court-roll-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.court-roll-sheet .court-roll-header {
  text-align: center;
  color: #000000;
  background: #ffffff;
  margin: 0 0 3.5mm 0;
  padding: 0 0 2mm 0;
  border-bottom: 1pt solid #000000;
  break-inside: avoid;
  page-break-inside: avoid;
}
.court-roll-sheet .court-roll-office {
  margin: 0;
  font-size: 13pt;
  font-weight: 700;
  line-height: 1.35;
  color: #000000;
}
.court-roll-sheet .court-roll-lawyer {
  margin: 0.5mm 0 0 0;
  font-size: 10pt;
  font-weight: 700;
  line-height: 1.35;
  color: #000000;
}
.court-roll-sheet .court-roll-contact {
  margin: 0.8mm 0 0 0;
  font-size: 8pt;
  font-weight: 400;
  line-height: 1.35;
  color: #000000;
}
.court-roll-sheet .court-roll-period {
  margin: 2mm 0 0 0;
  font-size: 11pt;
  font-weight: 700;
  line-height: 1.35;
  color: #000000;
}
.court-roll-sheet .court-roll-court-filter {
  margin: 0.8mm 0 0 0;
  font-size: 9pt;
  font-weight: 700;
  line-height: 1.35;
  color: #000000;
}
.court-roll-sheet .court-roll-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  background: #ffffff;
  color: #000000;
  margin: 0;
}
.court-roll-sheet .court-roll-table thead {
  display: table-header-group;
}
.court-roll-sheet .court-roll-table th,
.court-roll-sheet .court-roll-table td {
  border: 0.75pt solid #000000;
  padding: 1.6mm 1.4mm;
  vertical-align: top;
  text-align: right;
  color: #000000;
  background: #ffffff;
  overflow-wrap: anywhere;
  word-break: break-word;
  white-space: normal;
  font-size: 8.5pt;
  line-height: 1.4;
}
.court-roll-sheet .court-roll-table thead th {
  font-weight: 700;
  text-align: center;
  vertical-align: middle;
  padding: 2mm 1mm;
  font-size: 8.5pt;
  background: #ffffff;
  color: #000000;
}
.court-roll-sheet .court-roll-day-lead {
  break-inside: avoid;
  page-break-inside: avoid;
}
.court-roll-sheet .court-roll-day-divider td {
  text-align: center;
  vertical-align: middle;
  font-weight: 700;
  font-size: 9.5pt;
  padding: 1.8mm 2mm;
  background: #ffffff;
  color: #000000;
  border: 0.75pt solid #000000;
}
.court-roll-sheet .court-roll-row {
  break-inside: avoid;
  page-break-inside: avoid;
}
.court-roll-sheet .court-roll-row td {
  height: 15mm;
}
.court-roll-sheet .court-roll-seq {
  text-align: center !important;
  vertical-align: middle !important;
  font-weight: 700;
  padding-inline: 0.8mm;
}
.court-roll-sheet .court-roll-case-cell {
  text-align: center !important;
}
.court-roll-sheet .court-roll-ref {
  direction: ltr;
  unicode-bidi: isolate;
  display: inline-block;
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.court-roll-sheet .court-roll-sub {
  display: block;
  margin-top: 0.8mm;
  font-size: 7.5pt;
  line-height: 1.35;
}
.court-roll-sheet .court-roll-party-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.court-roll-sheet .court-roll-party-item + .court-roll-party-item {
  margin-top: 0.8mm;
}
.court-roll-sheet .court-roll-blank-cell {
  padding: 0 !important;
  background: #ffffff !important;
}
@media print {
  .court-roll-sheet {
    width: 100% !important;
    max-width: none !important;
    margin: 0 !important;
    padding: 0 !important;
    border: 0 !important;
    background: #ffffff !important;
    color: #000000 !important;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
}
`;