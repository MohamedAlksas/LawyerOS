import { Prisma } from '@prisma/client';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { IdempotencyPayloadMismatchError, IdempotencyConcurrentConflictError } from '@/lib/idempotency';
import { CalendarValidationError } from '@/lib/cairo-date';
import { CrossMatterLinkForbiddenError } from '@/modules/matters/matter-types';
import {
  DocumentNotFoundError,
  DocumentNotReadyError,
  DocumentValidationError,
} from '@/modules/documents/document-types';
import {
  SchedulingValidationError, ConcurrencyConflictError, NotFoundError, UnsupportedTransitionError,
  MatterArchivedError, ProceedingArchivedError, ActiveObligationError, UnauthorizedError, type ActionResult,
} from './hearing-types';

const SERIALIZATION_OR_DEADLOCK_SQLSTATES = new Set(['40P01', '40001', '55P03']);

export function isSerializationOrDeadlockError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    if (current instanceof Prisma.PrismaClientKnownRequestError) {
      if (current.code === 'P2034') return true;
      const meta = current.meta as
        | {
            code?: unknown;
            driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } };
          }
        | undefined;
      if (typeof meta?.code === 'string' && SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(meta.code)) {
        return true;
      }
      const adapterCause = meta?.driverAdapterError?.cause;
      if (
        (typeof adapterCause?.originalCode === 'string' &&
          SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(adapterCause.originalCode)) ||
        adapterCause?.kind === 'TransactionWriteConflict'
      ) {
        return true;
      }
    }

    const rec = current as {
      code?: unknown;
      originalCode?: unknown;
      kind?: unknown;
      meta?: {
        code?: unknown;
        driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } };
      };
      cause?: unknown;
    };
    if (
      rec.code === 'P2034' ||
      (typeof rec.code === 'string' && SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(rec.code)) ||
      (typeof rec.originalCode === 'string' &&
        SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(rec.originalCode)) ||
      rec.kind === 'TransactionWriteConflict'
    ) {
      return true;
    }
    if (rec.meta && typeof rec.meta === 'object') {
      if (
        typeof rec.meta.code === 'string' &&
        SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(rec.meta.code)
      ) {
        return true;
      }
      const metaAdapterCause = rec.meta.driverAdapterError?.cause;
      if (
        (typeof metaAdapterCause?.originalCode === 'string' &&
          SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(metaAdapterCause.originalCode)) ||
        metaAdapterCause?.kind === 'TransactionWriteConflict'
      ) {
        return true;
      }
    }

    current = rec.cause;
  }
  return false;
}

export function hearingError(error: unknown): ActionResult<never> {
  if (
    error instanceof SchedulingValidationError ||
    error instanceof DocumentValidationError ||
    error instanceof CalendarValidationError
  ) {
    return {
      success: false,
      error: error.message,
      code: 'VALIDATION_ERROR',
      fieldErrors: error.fieldErrors,
    };
  }

  if (error instanceof CrossMatterLinkForbiddenError) {
    return {
      success: false,
      error: error.message,
      code: 'CROSS_MATTER_LINK_FORBIDDEN',
    };
  }

  if (error instanceof DocumentNotReadyError) {
    return {
      success: false,
      error: error.message,
      code: 'DOCUMENT_NOT_READY',
    };
  }

  if (
    error instanceof ConcurrencyConflictError ||
    isSerializationOrDeadlockError(error) ||
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')
  ) {
    return {
      success: false,
      error:
        error instanceof ConcurrencyConflictError
          ? error.message
          : new ConcurrencyConflictError().message,
      code: 'CONCURRENCY_CONFLICT',
    };
  }

  if (error instanceof NotFoundError || error instanceof DocumentNotFoundError) {
    return {
      success: false,
      error: error.message,
      code: 'NOT_FOUND',
    };
  }

  if (error instanceof UnsupportedTransitionError) {
    return {
      success: false,
      error: error.message,
      code: 'UNSUPPORTED_TRANSITION',
    };
  }

  if (error instanceof MatterArchivedError) {
    return {
      success: false,
      error: error.message,
      code: 'MATTER_ARCHIVED',
    };
  }

  if (error instanceof ProceedingArchivedError) {
    return {
      success: false,
      error: error.message,
      code: 'PROCEEDING_ARCHIVED',
    };
  }

  if (error instanceof ActiveObligationError) {
    return {
      success: false,
      error: error.message,
      code: 'ACTIVE_OBLIGATION',
    };
  }

  if (error instanceof IdempotencyPayloadMismatchError) {
    return {
      success: false,
      error: error.message,
      code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
    };
  }

  if (error instanceof IdempotencyConcurrentConflictError) {
    return {
      success: false,
      error: error.message,
      code: 'IDEMPOTENCY_CONCURRENT_CONFLICT',
    };
  }

  if (error instanceof AuthenticationError || error instanceof UnauthorizedError) {
    return {
      success: false,
      error: error.message || 'يجب تسجيل الدخول لإتمام هذه العملية.',
      code: error instanceof AuthenticationError ? error.code : 'UNAUTHENTICATED',
    };
  }

  if (error instanceof AuthorizationError) {
    return {
      success: false,
      error: 'غير مصرح للقيام بهذه العملية.',
      code: 'FORBIDDEN',
    };
  }

  return {
    success: false,
    error: 'حدث خطأ غير متوقع أثناء تنفيذ العملية. حاول مرة أخرى.',
    code: 'INTERNAL_ERROR',
  };
}
