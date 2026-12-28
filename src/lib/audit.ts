import { Prisma } from '@prisma/client';

export interface RecordAuditParams {
  userId: string;
  action: string;
  entityType: string;
  entityId: string;
  changedFields?: Record<string, unknown> | null;
  reason?: string | null;
  requestId?: string | null;
}

export interface AuditExecutionOptions {
  simulateFailure?: boolean;
}

function sanitizeAuditValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return '[REDACTED_BINARY]';
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return '[REDACTED_NON_JSON]';
  }
  if (value === undefined) {
    return null;
  }
  if (value instanceof Set) {
    if (seen.has(value)) {
      return '[CIRCULAR]';
    }
    seen.add(value);
    try {
      return Array.from(value.values()).map((item) => sanitizeAuditValue(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value instanceof Map) {
    if (seen.has(value)) {
      return '[CIRCULAR]';
    }
    seen.add(value);
    try {
      return Array.from(value.entries()).map(([k, v]) => {
        if (typeof k === 'string') {
          const normalizedKey = k.toLowerCase().replace(/[_-]/g, '');
          if (isSensitiveAuditKey(normalizedKey)) {
            return [sanitizeAuditValue(k, seen), '[REDACTED_SECRET]'];
          }
          if (normalizedKey === 'identity') {
            if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
              const idObj =
                v instanceof Map ? Object.fromEntries(v.entries()) : (v as Record<string, unknown>);
              return [
                sanitizeAuditValue(k, seen),
                {
                  identificationType: sanitizeAuditValue(idObj.identificationType, seen),
                  ...(typeof idObj.deleted === 'boolean' ? { deleted: idObj.deleted } : {}),
                },
              ];
            }
            return [sanitizeAuditValue(k, seen), '[REDACTED_SECRET]'];
          }
          if (normalizedKey === 'number') {
            return [sanitizeAuditValue(k, seen), maskAuditNumberValue(v, seen)];
          }
        }
        return [sanitizeAuditValue(k, seen), sanitizeAuditValue(v, seen)];
      });
    } finally {
      seen.delete(value);
    }
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[CIRCULAR]';
    }
    seen.add(value);
    try {
      return value.map((item) => sanitizeAuditValue(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === 'object' && value !== null) {
    return sanitizeAuditRecord(value as Record<string, unknown>, seen);
  }
  return value;
}

function isSensitiveAuditKey(normalizedKey: string): boolean {
  return (
    normalizedKey.includes('secret') ||
    normalizedKey.includes('password') ||
    normalizedKey.includes('token') ||
    normalizedKey.includes('encryptionkey') ||
    normalizedKey.includes('apikey') ||
    normalizedKey.includes('privatekey') ||
    normalizedKey.includes('objectkey') ||
    normalizedKey.includes('quarantinekey') ||
    normalizedKey.includes('readykey') ||
    normalizedKey.includes('storagekey') ||
    normalizedKey.includes('ciphertext') ||
    normalizedKey.includes('authtag') ||
    normalizedKey.includes('backupcode') ||
    normalizedKey.includes('recoverycode') ||
    normalizedKey.includes('totp') ||
    normalizedKey.includes('cookie') ||
    normalizedKey.includes('authorization') ||
    normalizedKey.includes('nationalid') ||
    normalizedKey.includes('passport') ||
    normalizedKey.includes('identificationnumber') ||
    normalizedKey.includes('identitynumber') ||
    normalizedKey === 'idnumber' ||
    normalizedKey === 'otp' ||
    normalizedKey === 'otpcode' ||
    normalizedKey === 'iv' ||
    normalizedKey === 'initializationvector' ||
    normalizedKey === 'publickey' ||
    normalizedKey === 'credentialid' ||
    normalizedKey === 'challenge' ||
    normalizedKey === 'attestation' ||
    normalizedKey === 'clientdatajson' ||
    normalizedKey === 'authenticatordata' ||
    normalizedKey === 'signature' ||
    normalizedKey === 'rawid'
  );
}

function maskShortOrLongNumber(value: string): string {
  const chars = Array.from(value);
  return chars.length < 8 ? '****' : `****${chars.slice(-4).join('')}`;
}

function maskAuditNumberValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return maskShortOrLongNumber(value);
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return maskShortOrLongNumber(String(value));
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      return value.map((item) => maskAuditNumberValue(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) return { circular: '[CIRCULAR]' };
    seen.add(value);
    try {
      const entries = value instanceof Map ? Array.from(value.entries()) : Object.entries(value);
      const out: Record<string, unknown> = {};
      for (const [k, v] of entries) {
        out[String(k)] = maskAuditNumberValue(v, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function sanitizeAuditRecord(
  payload: Record<string, unknown>,
  seen: WeakSet<object>
): Record<string, unknown> {
  if (seen.has(payload)) {
    return { circular: '[CIRCULAR]' };
  }
  seen.add(payload);

  try {
    const sanitized: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined) {
        continue;
      }
      const lowerKey = key.toLowerCase();
      const normalizedKey = lowerKey.replace(/[_-]/g, '');

      // Redact secret keys, passwords, tokens, MFA secrets, auth headers, storage keys, and sensitive identity keys
      if (isSensitiveAuditKey(normalizedKey)) {
        sanitized[key] = '[REDACTED_SECRET]';
        continue;
      }

      // Keep only the identity document type (and deletion flag when deleting) in audit history.
      if (normalizedKey === 'identity') {
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          const idObj =
            value instanceof Map ? Object.fromEntries(value.entries()) : (value as Record<string, unknown>);
          sanitized[key] = {
            identificationType: sanitizeAuditValue(idObj.identificationType, seen),
            ...(typeof idObj.deleted === 'boolean' ? { deleted: idObj.deleted } : {}),
          };
        } else {
          sanitized[key] = '[REDACTED_SECRET]';
        }
        continue;
      }

      if (normalizedKey === 'number') {
        sanitized[key] = maskAuditNumberValue(value, seen);
        continue;
      }

      sanitized[key] = sanitizeAuditValue(value, seen);
    }

    return sanitized;
  } finally {
    seen.delete(payload);
  }
}

/**
 * Redacts potentially sensitive values from audit event metadata.
 * Explicitly guards against leaking plaintext national IDs, passports,
 * crypto keys, passwords, or tokens into the immutable audit trail.
 */
export function sanitizeAuditPayload(payload?: Record<string, unknown> | null): Prisma.InputJsonValue | undefined {
  if (!payload) return undefined;
  return sanitizeAuditRecord(payload, new WeakSet<object>()) as Prisma.InputJsonValue;
}

/**
 * Records an immutable audit event atomically within an existing Prisma transaction.
 * If the audit insert fails (or simulateFailure is triggered), the entire transaction aborts.
 */
export async function recordAuditEvent(
  tx: Prisma.TransactionClient,
  params: RecordAuditParams,
  options: AuditExecutionOptions = {}
): Promise<void> {
  if (options.simulateFailure) {
    throw new Error('SIMULATED_AUDIT_TRANSACTION_FAILURE');
  }

  const sanitizedChanges = sanitizeAuditPayload(params.changedFields);

  await tx.auditEvent.create({
    data: {
      userId: params.userId,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      changedFields: sanitizedChanges,
      reason: params.reason ?? null,
      requestId: params.requestId ?? null,
    },
  });
}

