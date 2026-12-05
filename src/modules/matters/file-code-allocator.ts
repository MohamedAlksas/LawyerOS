import { Prisma } from '@prisma/client';

const CAIRO_YEAR_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Cairo',
  calendar: 'gregory',
  numberingSystem: 'latn',
  year: 'numeric',
});

/**
 * Returns the current Gregorian year evaluated strictly in Africa/Cairo timezone.
 * Defends against client/server host time drift across year transitions.
 */
export function getCairoYear(date: Date = new Date()): number {
  return parseInt(CAIRO_YEAR_FORMATTER.format(date), 10);
}

/**
 * Atomically allocates a sequential file code for the given year (format: YYYY/NNNN).
 * Uses a single atomic INSERT ... ON CONFLICT DO UPDATE ... RETURNING statement on file_code_sequence.
 * Completely immune to COUNT(*) + 1 or MAX(id) + 1 write skew and race conditions.
 */
export async function allocateFileCode(
  tx: Prisma.TransactionClient,
  overrideYear?: number
): Promise<string> {
  const year = overrideYear ?? getCairoYear();

  const rows = await tx.$queryRaw<Array<{ allocatedVal: number }>>`
    INSERT INTO file_code_sequence (year, "nextVal", "updatedAt")
    VALUES (${year}, 2, NOW())
    ON CONFLICT (year) DO UPDATE
      SET "nextVal" = file_code_sequence."nextVal" + 1,
          "updatedAt" = NOW()
    RETURNING ("nextVal" - 1) AS "allocatedVal"
  `;

  if (!rows || rows.length === 0) {
    throw new Error(`Failed to acquire atomic sequence value for year ${year}`);
  }

  const currentVal = Number(rows[0].allocatedVal);

  // Return formatted code: YYYY/NNNN
  return `${year}/${String(currentVal).padStart(4, '0')}`;
}
