'use client';

import React from 'react';
import {
  COURT_ROLL_COLUMNS,
  COURT_ROLL_SHEET_CSS,
  flattenDayGroupRows,
  formatCourtRollPartyLabel,
  getCourtRollRowOversizedWarning,
  getProceedingInstanceTagAr,
} from '@/modules/operations/court-roll-shared';
import type {
  CourtRollDataDTO,
  CourtRollPartyCapacityDTO,
  CourtRollRowDTO,
} from '@/modules/operations/court-roll-types';

export interface CourtRollReviewNotice {
  key: string;
  hearingId: string;
  hearingDateArabic: string;
  dailySequenceArabic: string;
  courtName: string;
  caseNumberLabel: string;
  historyWarningAr: string | null;
  notesAr: string | null;
  oversizedWarning: string | null;
}

export function collectCourtRollReviewNotices(
  roll: CourtRollDataDTO
): CourtRollReviewNotice[] {
  const notices: CourtRollReviewNotice[] = [];
  for (const dayGroup of roll.dayGroups) {
    const rows = flattenDayGroupRows(dayGroup);
    for (const row of rows) {
      const historyWarningAr = row.previousHearing.historyWarningAr?.trim() || null;
      const oversizedWarning = getCourtRollRowOversizedWarning(row);
      if (historyWarningAr || oversizedWarning) {
        notices.push({
          key: `${dayGroup.hearingDate}-${row.hearingId}`,
          hearingId: row.hearingId,
          hearingDateArabic: dayGroup.hearingDateArabic,
          dailySequenceArabic: row.dailySequenceArabic,
          courtName: row.courtName,
          caseNumberLabel: row.caseNumberLabel,
          historyWarningAr,
          notesAr: row.previousHearing.notesAr?.trim() || null,
          oversizedWarning,
        });
      }
    }
  }
  return notices;
}

function renderPartyCellContent(parties: CourtRollPartyCapacityDTO[]): React.ReactNode {
  if (parties.length === 0) return null;
  if (parties.length === 1) {
    return formatCourtRollPartyLabel(parties[0]);
  }
  return (
    <ul className="court-roll-party-list">
      {parties.map((party) => (
        <li key={party.matterPartyId} className="court-roll-party-item">
          {formatCourtRollPartyLabel(party)}
        </li>
      ))}
    </ul>
  );
}

function CourtRollRow({ row }: { row: CourtRollRowDTO }) {
  const instanceTag = getProceedingInstanceTagAr(row.proceedingInstance);
  const caseQualifiers = [row.registerType?.trim() || '', instanceTag || '']
    .filter(Boolean)
    .join(' — ');
  const prevPrimary = row.previousHearing.displayTextAr?.trim() || '';
  const prevNote =
    prevPrimary && row.previousHearing.notesAr?.trim()
      ? row.previousHearing.notesAr.trim()
      : '';

  return (
    <tr className="court-roll-row" data-testid={`court-roll-row-${row.hearingId}`}>
      <td className="court-roll-seq">{row.dailySequenceArabic}</td>
      <td>
        {row.courtName}
        {row.circuit && <span className="court-roll-sub">{row.circuit}</span>}
      </td>
      <td className="court-roll-case-cell">
        <bdi dir="ltr" className="court-roll-ref">
          {row.caseNumberLabel}
        </bdi>
        {caseQualifiers && <span className="court-roll-sub">{caseQualifiers}</span>}
      </td>
      <td>{renderPartyCellContent(row.clients)}</td>
      <td>{renderPartyCellContent(row.opponents)}</td>
      <td>
        {prevPrimary}
        {prevNote && <span className="court-roll-sub">{prevNote}</span>}
      </td>
      <td className="court-roll-blank-cell" />
      <td className="court-roll-blank-cell" />
    </tr>
  );
}

export function CourtRollSheet({ roll }: { roll: CourtRollDataDTO }) {
  const addressPart = roll.officeHeading.address?.trim() || '';
  const contactPart = roll.officeHeading.contactLine?.trim() || '';

  return (
    <>
      <style>{COURT_ROLL_SHEET_CSS}</style>
      <section
        className="court-roll-sheet"
        data-testid="court-roll-sheet"
        lang="ar-EG"
        dir="rtl"
      >
        <header className="court-roll-header">
          <h2 className="court-roll-office">{roll.officeHeading.officeName}</h2>
          {roll.officeHeading.lawyerName && (
            <p className="court-roll-lawyer">{roll.officeHeading.lawyerName}</p>
          )}
          {(addressPart || contactPart) && (
            <p className="court-roll-contact">
              {addressPart}
              {addressPart && contactPart ? ' • ' : ''}
              {contactPart && <bdi dir="ltr">{contactPart}</bdi>}
            </p>
          )}
          <p className="court-roll-period">{roll.periodTitleAr}</p>
          {roll.filters.courtName && (
            <p className="court-roll-court-filter">المحكمة: {roll.filters.courtName}</p>
          )}
        </header>

        <table className="court-roll-table" data-testid="court-roll-table">
          <caption className="court-roll-sr-only">{roll.periodTitleAr}</caption>
          <colgroup>
            {COURT_ROLL_COLUMNS.map((col) => (
              <col key={col.key} style={{ width: col.width }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {COURT_ROLL_COLUMNS.map((col) => (
                <th key={col.key} scope="col">
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          {roll.dayGroups.map((dayGroup) => {
            const rows = flattenDayGroupRows(dayGroup);
            if (rows.length === 0) return null;
            const firstRow = rows[0];
            const restRows = rows.slice(1);
            return (
              <React.Fragment key={dayGroup.hearingDate}>
                <tbody className="court-roll-day-lead">
                  <tr
                    className="court-roll-day-divider"
                    data-testid={`court-roll-day-${dayGroup.hearingDate}`}
                  >
                    <td colSpan={COURT_ROLL_COLUMNS.length}>
                      {dayGroup.hearingDateArabic}
                    </td>
                  </tr>
                  <CourtRollRow row={firstRow} />
                </tbody>
                {restRows.length > 0 && (
                  <tbody className="court-roll-day-rest">
                    {restRows.map((row) => (
                      <CourtRollRow key={row.hearingId} row={row} />
                    ))}
                  </tbody>
                )}
              </React.Fragment>
            );
          })}
        </table>
      </section>
    </>
  );
}