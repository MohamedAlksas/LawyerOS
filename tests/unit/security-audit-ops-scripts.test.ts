import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decryptKeyEscrowBundle,
  encryptKeyEscrowBundle,
} from '../../ops/scripts/key-escrow.mjs';
import {
  extractPdfText,
  MAX_SINGLE_STREAM_INFLATED_BYTES,
  verifyPdfContent,
} from '../../ops/scripts/pdf-verify.mjs';
import {
  collectCredentialSecrets,
  createRedactedError,
  redactSecretsInText,
} from '../../ops/scripts/backup-lib.mjs';

function buildMinimalPdf(objects: Array<{ dict?: string; stream?: Buffer }>): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [0];
  let cursor = chunks[0].length;

  objects.forEach((obj, idx) => {
    const id = idx + 1;
    offsets.push(cursor);
    const header = Buffer.from(`${id} 0 obj\n${obj.dict ?? ''}`, 'latin1');
    const body = obj.stream
      ? Buffer.concat([
          header,
          Buffer.from('\nstream\n', 'latin1'),
          obj.stream,
          Buffer.from('\nendstream\nendobj\n', 'latin1'),
        ])
      : Buffer.concat([header, Buffer.from('\nendobj\n', 'latin1')]);
    chunks.push(body);
    cursor += body.length;
  });

  const xrefPos = cursor;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

describe('Security Audit Batch 4: Ops, Crypto, PDF & Redaction Scripts', () => {
  it('F-9982fcf1c3: enforces salt, IV, authTag lengths and non-empty strings in decryptKeyEscrowBundle', () => {
    const passphrase = 'synthetic-escrow-passphrase-2026!';
    const payload = {
      partyIdentityKeys: { 'k-1': 'a'.repeat(64) },
      betterAuthSecret: 'b'.repeat(48),
    };
    const validBundle = encryptKeyEscrowBundle({ passphrase, payload });
    const decrypted = decryptKeyEscrowBundle({ bundle: validBundle, passphrase });
    expect(decrypted.betterAuthSecret).toBe(payload.betterAuthSecret);

    // Truncated 4-byte authTag rejected
    expect(() =>
      decryptKeyEscrowBundle({
        bundle: {
          ...validBundle,
          cipher: {
            ...validBundle.cipher,
            authTagBase64: Buffer.from(validBundle.cipher.authTagBase64, 'base64')
              .subarray(0, 4)
              .toString('base64'),
          },
        },
        passphrase,
      })
    ).toThrow(/authTag must be 16 bytes/);

    // Wrong IV lengths rejected
    for (const ivLen of [8, 16]) {
      expect(() =>
        decryptKeyEscrowBundle({
          bundle: {
            ...validBundle,
            cipher: {
              ...validBundle.cipher,
              ivBase64: Buffer.alloc(ivLen, 1).toString('base64'),
            },
          },
          passphrase,
        })
      ).toThrow(/iv must be 12 bytes/);
    }

    // Wrong salt lengths rejected
    for (const saltLen of [0, 8]) {
      expect(() =>
        decryptKeyEscrowBundle({
          bundle: {
            ...validBundle,
            kdf: {
              ...validBundle.kdf,
              saltBase64: Buffer.alloc(saltLen, 2).toString('base64'),
            },
          },
          passphrase,
        })
      ).toThrow(/salt|missing or non-string/);
    }

    // Non-string envelope fields rejected
    expect(() =>
      decryptKeyEscrowBundle({
        bundle: {
          ...validBundle,
          ciphertextBase64: 12345 as unknown as string,
        },
        passphrase,
      })
    ).toThrow(/missing or non-string/);

    // Empty decoded ciphertext rejected
    expect(() =>
      decryptKeyEscrowBundle({
        bundle: {
          ...validBundle,
          ciphertextBase64: '===',
        },
        passphrase,
      })
    ).toThrow(/ciphertext is empty/);
  });

  it('keeps a compressed final CR byte before the PDF stream delimiter', () => {
    const stream = deflateSync('BT (roll-DD) Tj ET');
    expect(stream.at(-1)).toBe(0x0d);
    const pdf = buildMinimalPdf([
      { dict: '<< /Type /Catalog /Pages 2 0 R >>' },
      { dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { dict: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
      { dict: `<< /Filter /FlateDecode /Length ${stream.length} >>`, stream },
    ]);
    expect(extractPdfText(pdf).text).toContain('roll-DD');
  });

  it('F-974d52f3d4: bounds single-stream and cumulative FlateDecode decompression in pdf-verify', () => {
    const singleBomb = deflateSync(Buffer.alloc(MAX_SINGLE_STREAM_INFLATED_BYTES + 1024, 0));
    const singleBombPdf = buildMinimalPdf([
      { dict: '<< /Type /Catalog /Pages 2 0 R >>' },
      { dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { dict: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
      {
        dict: `<< /Filter /FlateDecode /Length ${singleBomb.length} >>`,
        stream: singleBomb,
      },
    ]);
    expect(() => extractPdfText(singleBombPdf)).toThrow(/PDF_DECOMPRESSION_LIMIT_EXCEEDED/);
    expect(() => verifyPdfContent(singleBombPdf)).toThrow(/PDF_DECOMPRESSION_LIMIT_EXCEEDED/);

    // Cumulative budget: 5 x 14 MiB = 70 MiB > 64 MiB total cap
    const chunk = deflateSync(Buffer.alloc(14 * 1024 * 1024, 0x41));
    const cumulativePdf = buildMinimalPdf([
      { dict: '<< /Type /Catalog /Pages 2 0 R >>' },
      { dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { dict: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
      { dict: `<< /Filter /FlateDecode /Length ${chunk.length} >>`, stream: chunk },
      { dict: `<< /Filter /FlateDecode /Length ${chunk.length} >>`, stream: chunk },
      { dict: `<< /Filter /FlateDecode /Length ${chunk.length} >>`, stream: chunk },
      { dict: `<< /Filter /FlateDecode /Length ${chunk.length} >>`, stream: chunk },
      { dict: `<< /Filter /FlateDecode /Length ${chunk.length} >>`, stream: chunk },
    ]);
    expect(() => extractPdfText(cumulativePdf)).toThrow(/PDF_DECOMPRESSION_LIMIT_EXCEEDED/);
  });

  it('F-57aae64b76: terminates cleanly on unmatched closing delimiters in PDF content streams', () => {
    const content = 'BT (hello) Tj ] ) > (world) Tj ET';
    const pdf = buildMinimalPdf([
      { dict: '<< /Type /Catalog /Pages 2 0 R >>' },
      { dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { dict: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
      {
        dict: `<< /Length ${Buffer.byteLength(content, 'latin1')} >>`,
        stream: Buffer.from(content, 'latin1'),
      },
    ]);
    const extracted = extractPdfText(pdf);
    expect(extracted.text).toContain('hello');
    expect(extracted.text).toContain('world');
  });

  it('X-aa08abca34 & F-00a972fc71: redacts URL credentials, env assignments, and raw secrets across scripts', () => {
    const dbSecret = 'SuperSecretPgPass123!';
    const resticSecret = 'SuperSecretResticPass456!';
    const r2Secret = 'SuperSecretR2Key789!';
    const dbUrl = `postgresql://admin:${dbSecret}@127.0.0.1:5432/lawoffice_test`;
    const secrets = collectCredentialSecrets([dbUrl, resticSecret, r2Secret]);

    const raw = [
      `PG_DUMP_FAILED: connection failed for ${dbUrl}`,
      `RESTIC_PASSWORD=${resticSecret}`,
      `endpoint=https://keyid:${r2Secret}@r2.example.invalid/bucket`,
      `repo=s3:https://ak:${r2Secret}@r2.example.invalid/bkt`,
      `raw=${dbSecret}`,
      'code=RESTORE_MODE_ACTIVE',
    ].join('\n');
    const redacted = redactSecretsInText(raw, secrets);

    expect(redacted).not.toContain(dbSecret);
    expect(redacted).not.toContain(resticSecret);
    expect(redacted).not.toContain(r2Secret);
    expect(redacted).toContain('PG_DUMP_FAILED');
    expect(redacted).toContain('RESTORE_MODE_ACTIVE');

    const origErr = new Error(`boom ${dbUrl}`) as Error & { code?: string };
    origErr.code = 'ECONNREFUSED';
    const wrapped = createRedactedError(origErr, secrets) as Error & { code?: string };
    expect(wrapped.message).not.toContain(dbSecret);
    expect(wrapped.code).toBe('ECONNREFUSED');

    // Real CLI subprocess redaction smoke check on reconcile-backups.mjs
    const reconcileScript = path.resolve(process.cwd(), 'ops/scripts/reconcile-backups.mjs');
    const recRes = spawnSync(process.execPath, [reconcileScript], {
      env: {
        ...process.env,
        DATABASE_URL: `postgresql://user:${dbSecret}@127.0.0.1:1/lawoffice_nonexistent_test`,
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(recRes.status).not.toBe(0);
    expect(recRes.stderr).not.toContain(dbSecret);

    // Real CLI subprocess redaction smoke check on run-retention.mjs
    const retentionScript = path.resolve(process.cwd(), 'ops/scripts/run-retention.mjs');
    const retRes = spawnSync(process.execPath, [retentionScript, '--dry-run=true'], {
      env: {
        ...process.env,
        RESTIC_REPOSITORY: `s3:https://ak:${r2Secret}@127.0.0.1:1/nonexistent`,
        RESTIC_PASSWORD: resticSecret,
        RESTORE_MODE: 'false',
        LAWOFFICE_SHELL_RESTORE_MODE: '__UNSET__',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(retRes.status).not.toBe(0);
    expect(retRes.stderr).not.toContain(resticSecret);
    expect(retRes.stderr).not.toContain(r2Secret);

    // Real CLI subprocess redaction smoke check on run-backup.mjs
    const backupScript = path.resolve(process.cwd(), 'ops/scripts/run-backup.mjs');
    const bkpRes = spawnSync(process.execPath, [backupScript, '--storage-root', osTmpLike()], {
      env: {
        ...process.env,
        DATABASE_URL: `postgresql://user:${dbSecret}@127.0.0.1:1/lawoffice_nonexistent_test`,
        RESTIC_PASSWORD: resticSecret,
        RESTORE_MODE: 'false',
        LAWOFFICE_SHELL_RESTORE_MODE: '__UNSET__',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(bkpRes.status).not.toBe(0);
    expect(bkpRes.stderr).not.toContain(dbSecret);
    expect(bkpRes.stderr).not.toContain(resticSecret);
  });
});

function osTmpLike(): string {
  return path.resolve(process.cwd(), 'ops');
}
