import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { normalizeArabicText } from '../src/lib/normalization';

type ReferenceTableName = 'court' | 'practice_area' | 'storage_location';

interface ReferenceRow {
  id: string;
  name: string;
  nameNormalized: string | null;
  isActive: boolean;
  linkedCount: number;
}

interface TableSpec {
  table: ReferenceTableName;
  linkedEntityLabel: 'proceedings' | 'matters';
  query: string;
}

const TABLE_SPECS: TableSpec[] = [
  {
    table: 'court',
    linkedEntityLabel: 'proceedings',
    query: `
      SELECT
        c."id",
        c."name",
        c."nameNormalized",
        c."isActive",
        COUNT(p."id")::INT AS "linkedCount"
      FROM public."court" c
      LEFT JOIN public."proceeding" p ON p."courtId" = c."id"
      GROUP BY c."id", c."name", c."nameNormalized", c."isActive"
      ORDER BY c."id" ASC
    `,
  },
  {
    table: 'practice_area',
    linkedEntityLabel: 'matters',
    query: `
      SELECT
        pa."id",
        pa."name",
        pa."nameNormalized",
        pa."isActive",
        COUNT(m."id")::INT AS "linkedCount"
      FROM public."practice_area" pa
      LEFT JOIN public."matter" m ON m."practiceAreaId" = pa."id"
      GROUP BY pa."id", pa."name", pa."nameNormalized", pa."isActive"
      ORDER BY pa."id" ASC
    `,
  },
  {
    table: 'storage_location',
    linkedEntityLabel: 'matters',
    query: `
      SELECT
        sl."id",
        sl."name",
        sl."nameNormalized",
        sl."isActive",
        COUNT(m."id")::INT AS "linkedCount"
      FROM public."storage_location" sl
      LEFT JOIN public."matter" m ON m."paperLocationId" = sl."id"
      GROUP BY sl."id", sl."name", sl."nameNormalized", sl."isActive"
      ORDER BY sl."id" ASC
    `,
  },
];

function loadDatabaseUrl(): string {
  if (!process.env.DATABASE_URL && typeof process.loadEnvFile === 'function') {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    for (const filename of ['.env.local', '.env']) {
      const envPath = path.join(repoRoot, filename);
      if (fs.existsSync(envPath)) {
        process.loadEnvFile(envPath);
        if (process.env.DATABASE_URL) {
          break;
        }
      }
    }
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required.');
  }
  return databaseUrl;
}

function formatRow(row: ReferenceRow, linkedEntityLabel: 'proceedings' | 'matters'): string {
  return `id=${row.id} | name=${JSON.stringify(row.name)} | nameNormalized=${JSON.stringify(row.nameNormalized)} | isActive=${row.isActive} | ${linkedEntityLabel}=${row.linkedCount}`;
}

async function main(): Promise<void> {
  const databaseUrl = loadDatabaseUrl();
  const client = new Client({ connectionString: databaseUrl });

  let totalIssues = 0;

  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');

    for (const spec of TABLE_SPECS) {
      const result = await client.query<ReferenceRow>(spec.query);
      const rows = result.rows;

      const nullOrBlankRows = rows.filter(
        (row) => row.nameNormalized === null || row.nameNormalized.trim() === ''
      );

      const byStoredNormalized = new Map<string, ReferenceRow[]>();
      for (const row of rows) {
        if (row.nameNormalized === null || row.nameNormalized.trim() === '') {
          continue;
        }
        const group = byStoredNormalized.get(row.nameNormalized) ?? [];
        group.push(row);
        byStoredNormalized.set(row.nameNormalized, group);
      }

      const duplicateStored = [...byStoredNormalized.entries()]
        .filter(([, group]) => group.length > 1)
        .sort(([a], [b]) => a.localeCompare(b));

      const byArabicNormalized = new Map<string, ReferenceRow[]>();
      for (const row of rows) {
        const computedKey = normalizeArabicText(row.name);
        const group = byArabicNormalized.get(computedKey) ?? [];
        group.push(row);
        byArabicNormalized.set(computedKey, group);
      }

      const arabicCollisions = [...byArabicNormalized.entries()]
        .filter(([, group]) => group.length > 1)
        .sort(([a], [b]) => a.localeCompare(b));

      const tableIssues =
        nullOrBlankRows.length + duplicateStored.length + arabicCollisions.length;
      totalIssues += tableIssues;

      console.log(
        `[${spec.table}] checked=${rows.length} rows (active=${rows.filter((r) => r.isActive).length}, inactive=${rows.filter((r) => !r.isActive).length}) | issues=${tableIssues}`
      );

      if (nullOrBlankRows.length > 0) {
        console.log(`  - NULL_OR_BLANK_NAME_NORMALIZED (${nullOrBlankRows.length} rows):`);
        for (const row of nullOrBlankRows) {
          console.log(`      * ${formatRow(row, spec.linkedEntityLabel)}`);
        }
      }

      if (duplicateStored.length > 0) {
        console.log(`  - DUPLICATE_NAME_NORMALIZED (${duplicateStored.length} keys):`);
        for (const [key, group] of duplicateStored) {
          console.log(`      * normalizedKey=${JSON.stringify(key)} (count=${group.length})`);
          for (const row of group) {
            console.log(`          - ${formatRow(row, spec.linkedEntityLabel)}`);
          }
        }
      }

      if (arabicCollisions.length > 0) {
        console.log(
          `  - ARABIC_NORMALIZATION_COLLISION via normalizeArabicText(name) (${arabicCollisions.length} keys):`
        );
        for (const [key, group] of arabicCollisions) {
          console.log(`      * normalizedKey=${JSON.stringify(key)} (count=${group.length})`);
          for (const row of group) {
            console.log(`          - ${formatRow(row, spec.linkedEntityLabel)}`);
          }
        }
      }
    }

    await client.query('COMMIT');
  } finally {
    await client.end().catch(() => undefined);
  }

  if (totalIssues > 0) {
    console.error(
      '\nFAILED: Reference table conflicts or blank nameNormalized values detected. Consolidate/disambiguate conflicting rows and backfill nameNormalized manually before applying unique index migrations.'
    );
    process.exitCode = 1;
    return;
  }

  console.log('\nPASS: All reference tables are clean and ready for unique nameNormalized indexes.');
  process.exitCode = 0;
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? `ERROR: ${error.message}` : 'ERROR: Failed to check reference duplicates.'
  );
  process.exitCode = 1;
});