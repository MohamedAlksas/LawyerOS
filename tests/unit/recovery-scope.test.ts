import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { collectionKeys } from '@/lib/visible-entries';
import { REVIEWED_FORWARD_SAFE_MIGRATIONS, verifyAdditiveForwardSafeSql } from '../../ops/scripts/release-baseline.mjs';

it('tracks list cardinalities even with the stripped runtime Prisma model', () => {
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  const keys = [...schema.matchAll(/model (\w+) \{([^}]+)\}/g)].flatMap(([, model, body]) =>
    [...body.matchAll(/^\s*(\w+)\s+\w+\[\]/gm)].map(([, name]) => model + '.' + name)
  );
  expect(collectionKeys).toEqual(new Set(keys));
});

it('accepts only the exact pinned lifecycle migration including function bodies', () => {
  const pin = REVIEWED_FORWARD_SAFE_MIGRATIONS['20261230000000_t20_reversible_entries'];
  const sql = readFileSync(pin.path, 'utf8');
  expect(verifyAdditiveForwardSafeSql(sql, pin).ok).toBe(true);
  expect(() => verifyAdditiveForwardSafeSql(sql.replace('FOR SHARE', 'FOR UPDATE'), pin))
    .toThrow('FORWARD_SAFE_SQL_REJECTED');
});
