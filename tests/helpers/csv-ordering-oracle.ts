export interface HearingFixtureRecord {
  id: string;
  hearingDateIso: string;
  hearingTime: string | null;
  createdAtMs: number;
  purposeMarker: string;
}

export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeExpectedHearingOrder(
  fixtures: HearingFixtureRecord[]
): HearingFixtureRecord[] {
  return [...fixtures].sort((a, b) => {
    const dateCmp = compareAscii(a.hearingDateIso, b.hearingDateIso);
    if (dateCmp !== 0) return dateCmp;

    if (a.hearingTime === null && b.hearingTime !== null) return 1;
    if (a.hearingTime !== null && b.hearingTime === null) return -1;
    if (a.hearingTime !== null && b.hearingTime !== null) {
      const timeCmp = compareAscii(a.hearingTime, b.hearingTime);
      if (timeCmp !== 0) return timeCmp;
    }

    if (a.createdAtMs !== b.createdAtMs) {
      return a.createdAtMs - b.createdAtMs;
    }

    return compareAscii(a.id, b.id);
  });
}

export function assertOrderedHearingCsv(params: {
  parsedRows: string[][];
  expectedFixtures: HearingFixtureRecord[];
  excludedMarkers?: string[];
}): void {
  const { parsedRows, expectedFixtures, excludedMarkers = [] } = params;

  if (parsedRows.length !== expectedFixtures.length + 1) {
    throw new Error(
      `CSV row count mismatch: expected ${expectedFixtures.length + 1} (header + ${expectedFixtures.length} rows), got ${parsedRows.length}`
    );
  }

  for (let rowIdx = 0; rowIdx < parsedRows.length; rowIdx++) {
    const row = parsedRows[rowIdx]!;
    for (const cell of row) {
      for (const excluded of excludedMarkers) {
        if (cell.includes(excluded)) {
          throw new Error(
            `Excluded marker "${excluded}" appeared in CSV at row ${rowIdx}`
          );
        }
      }
    }
  }

  const expected = computeExpectedHearingOrder(expectedFixtures);
  const dataRows = parsedRows.slice(1);
  const purposes = dataRows.map((row) => row[row.length - 2] ?? '');

  if (new Set(purposes).size !== expected.length) {
    throw new Error(
      `CSV uniqueness mismatch: expected ${expected.length} unique purpose rows, got ${new Set(purposes).size}`
    );
  }

  const matchedMarkers = new Set<string>();
  for (let idx = 0; idx < expected.length; idx++) {
    const expectedMarker = expected[idx]!.purposeMarker;
    const rowPurpose = purposes[idx] ?? '';
    if (!rowPurpose.includes(expectedMarker)) {
      throw new Error(
        `CSV order mismatch at index ${idx}: expected marker "${expectedMarker}", got "${rowPurpose}"`
      );
    }
    matchedMarkers.add(expectedMarker);
  }

  if (matchedMarkers.size !== expected.length) {
    throw new Error(
      `CSV set completeness mismatch: matched ${matchedMarkers.size} of ${expected.length} expected markers`
    );
  }
}