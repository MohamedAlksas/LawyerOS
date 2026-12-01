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

const SERIALIZATION_OR_DEADLOCK_SQLSTATES = new Set(['40P01', '40001']);

export function isSerializationOrDeadlockError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2034') return true;
    const meta = error.meta as
      | { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } }
      | undefined;
    if (typeof meta?.code === 'string' && SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(meta.code)) {
      return true;
    }
    const adapterCode = meta?.driverAdapterError?.cause?.originalCode;
    if (typeof adapterCode === 'string' && SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(adapterCode)) {
      return true;
    }
  }
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; cause?: { code?: unknown; originalCode?: unknown } };
    if (
      rec.code === 'P2034' ||
      (typeof rec.code === 'string' && SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(rec.code))
    ) {
      return true;
    }
    if (
      (typeof rec.cause?.code === 'string' &&
        SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(rec.cause.code)) ||
      (typeof rec.cause?.originalCode === 'string' &&
        SERIALIZATION_OR_DEADLOCK_SQLSTATES.has(rec.cause.originalCode))
    ) {
      return true;
    }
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

  if (error instanceof ConcurrencyConflictError || isSerializationOrDeadlockError(error)) {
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
    error: 'حدث خطأ غير متوقع أثناء معالجة الجلسة. حاول مرة أخرى.',
    code: 'INTERNAL_ERROR',
  };
}
