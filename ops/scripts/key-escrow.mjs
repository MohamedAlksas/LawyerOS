#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCliFlags } from './backup-lib.mjs';

const ESCROW_FORMAT = 'lawoffice-key-escrow';
const ESCROW_SCHEMA_VERSION = 1;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 8;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n >= 1024 && (n & (n - 1)) === 0;
}

function deriveKey(passphrase, salt, params = { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw new Error('INVALID_ESCROW_PASSPHRASE: passphrase must be at least 12 characters');
  }
  const { N, r, p } = params;
  if (!isPowerOfTwo(N) || N > MAX_SCRYPT_N) {
    throw new Error('INVALID_ESCROW_KDF: scrypt N must be a power of 2 between 1024 and 1048576');
  }
  if (!Number.isInteger(r) || r < 1 || r > MAX_SCRYPT_R) {
    throw new Error('INVALID_ESCROW_KDF: scrypt r must be an integer between 1 and 32');
  }
  if (!Number.isInteger(p) || p < 1 || p > MAX_SCRYPT_P) {
    throw new Error('INVALID_ESCROW_KDF: scrypt p must be an integer between 1 and 8');
  }
  const maxmem = Math.max(64 * 1024 * 1024, 128 * N * r * 2);
  if (maxmem > 256 * 1024 * 1024) {
    throw new Error('INVALID_ESCROW_KDF: scrypt memory cost exceeds safety ceiling');
  }
  return crypto.scryptSync(passphrase, salt, KEY_BYTES, {
    N,
    r,
    p,
    maxmem,
  });
}

export function encryptKeyEscrowBundle({ passphrase, payload }) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('INVALID_ESCROW_PAYLOAD: payload object is required');
  }
  if (!payload.partyIdentityKeys || typeof payload.partyIdentityKeys !== 'object') {
    throw new Error('INVALID_ESCROW_PAYLOAD: partyIdentityKeys map is required');
  }
  if (!payload.betterAuthSecret || typeof payload.betterAuthSecret !== 'string') {
    throw new Error('INVALID_ESCROW_PAYLOAD: betterAuthSecret is required');
  }

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const derivedKey = deriveKey(passphrase, salt);
  const plaintext = Buffer.from(
    JSON.stringify({
      ...payload,
      escrowCreatedAtUtc: payload.escrowCreatedAtUtc ?? new Date().toISOString(),
      emergencyOwnerInstructions:
        payload.emergencyOwnerInstructions ??
        'Keep this encrypted bundle and its passphrase in separate locations. Never store inside the backup repository or Git.',
    }),
    'utf8'
  );

  const aad = Buffer.from(`${ESCROW_FORMAT}:v${ESCROW_SCHEMA_VERSION}`, 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    format: ESCROW_FORMAT,
    schemaVersion: ESCROW_SCHEMA_VERSION,
    kdf: { algorithm: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, saltBase64: salt.toString('base64') },
    cipher: { algorithm: 'aes-256-gcm', ivBase64: iv.toString('base64'), authTagBase64: authTag.toString('base64') },
    ciphertextBase64: ciphertext.toString('base64'),
    keyIdsPresent: Object.keys(payload.partyIdentityKeys).sort(),
    createdAtUtc: new Date().toISOString(),
  };
}

export function decryptKeyEscrowBundle({ bundle, passphrase, requiredKeyIds = [] }) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('INVALID_ESCROW_BUNDLE: bundle object is required');
  }
  if (bundle.format !== ESCROW_FORMAT || bundle.schemaVersion !== ESCROW_SCHEMA_VERSION) {
    throw new Error('INVALID_ESCROW_BUNDLE: unsupported format or schemaVersion');
  }
  if (bundle.kdf?.algorithm !== 'scrypt' || bundle.cipher?.algorithm !== 'aes-256-gcm') {
    throw new Error('INVALID_ESCROW_BUNDLE: unsupported kdf or cipher algorithm');
  }

  const saltBase64 = bundle.kdf?.saltBase64;
  const ivBase64 = bundle.cipher?.ivBase64;
  const authTagBase64 = bundle.cipher?.authTagBase64;
  const ciphertextBase64 = bundle.ciphertextBase64;
  if (
    typeof saltBase64 !== 'string' || !saltBase64 ||
    typeof ivBase64 !== 'string' || !ivBase64 ||
    typeof authTagBase64 !== 'string' || !authTagBase64 ||
    typeof ciphertextBase64 !== 'string' || !ciphertextBase64
  ) {
    throw new Error('INVALID_ESCROW_BUNDLE: missing or non-string cryptographic envelope fields');
  }

  const salt = Buffer.from(saltBase64, 'base64');
  const iv = Buffer.from(ivBase64, 'base64');
  const authTag = Buffer.from(authTagBase64, 'base64');
  const ciphertext = Buffer.from(ciphertextBase64, 'base64');
  if (salt.length !== SALT_BYTES) {
    throw new Error(`INVALID_ESCROW_BUNDLE: salt must be ${SALT_BYTES} bytes`);
  }
  if (iv.length !== IV_BYTES) {
    throw new Error(`INVALID_ESCROW_BUNDLE: iv must be ${IV_BYTES} bytes`);
  }
  if (authTag.length !== AUTH_TAG_BYTES) {
    throw new Error(`INVALID_ESCROW_BUNDLE: authTag must be ${AUTH_TAG_BYTES} bytes`);
  }
  if (ciphertext.length === 0) {
    throw new Error('INVALID_ESCROW_BUNDLE: ciphertext is empty');
  }

  const derivedKey = deriveKey(passphrase, salt, {
    N: Number(bundle.kdf.N),
    r: Number(bundle.kdf.r),
    p: Number(bundle.kdf.p),
  });

  const aad = Buffer.from(`${ESCROW_FORMAT}:v${ESCROW_SCHEMA_VERSION}`, 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);

  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('ESCROW_DECRYPTION_FAILED: invalid passphrase or tampered escrow bundle');
  }

  const payload = JSON.parse(plaintext.toString('utf8'));
  const partyIdentityKeys = payload.partyIdentityKeys ?? {};
  const missingKeyIds = requiredKeyIds.filter(
    (keyId) => !Object.hasOwn(partyIdentityKeys, keyId) || !partyIdentityKeys[keyId]
  );
  if (missingKeyIds.length > 0) {
    throw new Error(`ESCROW_MISSING_REQUIRED_KEY_IDS: ${missingKeyIds.join(', ')}`);
  }

  return payload;
}

export function writeEscrowBundleFile(outPath, bundle) {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(bundle, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, resolved);
  return resolved;
}

export function readEscrowBundleFile(filePath) {
  const resolved = path.resolve(filePath);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('INVALID_ESCROW_FILE: must be a regular file');
  }
  return JSON.parse(fs.readFileSync(resolved, 'utf8'));
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseCliFlags(rest);
  const passphrase = process.env.KEY_ESCROW_PASSPHRASE || (flags['passphrase-file'] ? fs.readFileSync(String(flags['passphrase-file']), 'utf8').trim() : '');

  if (command === 'create') {
    const inputPath = flags.input;
    const outPath = flags.out;
    if (!inputPath || !outPath) {
      throw new Error('Usage: key-escrow.mjs create --input <keys.json> --out <bundle.enc.json>');
    }
    const payload = JSON.parse(fs.readFileSync(String(inputPath), 'utf8'));
    const bundle = encryptKeyEscrowBundle({ passphrase, payload });
    writeEscrowBundleFile(String(outPath), bundle);
    process.stdout.write(JSON.stringify({ ok: true, action: 'create', outPath: path.resolve(String(outPath)), keyIdsPresent: bundle.keyIdsPresent }) + '\n');
    return;
  }

  if (command === 'verify') {
    const bundlePath = flags.bundle;
    if (!bundlePath) {
      throw new Error('Usage: key-escrow.mjs verify --bundle <bundle.enc.json> [--required-key-ids k1,k2]');
    }
    const requiredKeyIds = flags['required-key-ids']
      ? String(flags['required-key-ids']).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const bundle = readEscrowBundleFile(String(bundlePath));
    const payload = decryptKeyEscrowBundle({ bundle, passphrase, requiredKeyIds });
    process.stdout.write(JSON.stringify({
      ok: true,
      action: 'verify',
      keyIdsPresent: Object.keys(payload.partyIdentityKeys ?? {}).sort(),
      hasBetterAuthSecret: Boolean(payload.betterAuthSecret),
      hasPartyIdempotencySecret: Boolean(payload.partyIdempotencySecret),
    }) + '\n');
    return;
  }

  if (command === 'extract') {
    const bundlePath = flags.bundle;
    const outPath = flags.out;
    if (!bundlePath || !outPath) {
      throw new Error('Usage: key-escrow.mjs extract --bundle <bundle.enc.json> --out <keys.json> [--required-key-ids k1,k2]');
    }
    const requiredKeyIds = flags['required-key-ids']
      ? String(flags['required-key-ids']).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const bundle = readEscrowBundleFile(String(bundlePath));
    const payload = decryptKeyEscrowBundle({ bundle, passphrase, requiredKeyIds });
    const resolvedOut = path.resolve(String(outPath));
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(resolvedOut, 0o600);
    process.stdout.write(JSON.stringify({ ok: true, action: 'extract', outPath: resolvedOut, keyIdsPresent: Object.keys(payload.partyIdentityKeys ?? {}).sort() }) + '\n');
    return;
  }

  throw new Error('Usage: key-escrow.mjs <create|verify|extract> [options]');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
