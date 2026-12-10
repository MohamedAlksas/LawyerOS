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
  AlreadyPostedError,
  AlreadyReversedError,
  ConcurrencyConflictError,
  ExcessAllocationError,
  FinanceValidationError,
  ImmutablePostedRecordError,
  InsufficientAdvanceError,
  MatterArchivedError,
  NotFoundError,
  OpeningBalanceConflictError,
  RefundCapacityExceededError,
  ReversalBlockedError,
  ScopeMismatchError,
  UnauthorizedError,
  UnsupportedTransactionKindError,
  UnsupportedTransitionError,
  type FinanceActionResult,
} from './finance-types';

const PG_CONCURRENCY_SQLSTATES = new Set(['40P01', '40001', '55P03']);

function isPgConcurrencyOrDeadlockError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 5) return false;
  const record = error as Record<string, unknown>;

  if (record.kind === 'TransactionWriteConflict') {
    return true;
  }
  if (typeof record.code === 'string') {
    if (record.code === 'P2034' || PG_CONCURRENCY_SQLSTATES.has(record.code)) {
      return true;
    }
  }
  if (typeof record.originalCode === 'string' && PG_CONCURRENCY_SQLSTATES.has(record.originalCode)) {
    return true;
  }
  if (typeof record.sqlState === 'string' && PG_CONCURRENCY_SQLSTATES.has(record.sqlState)) {
    return true;
  }

  return (
    isPgConcurrencyOrDeadlockError(record.cause, depth + 1) ||
    isPgConcurrencyOrDeadlockError(record.meta, depth + 1) ||
    isPgConcurrencyOrDeadlockError(record.driverAdapterError, depth + 1)
  );
}

function isPgTriggerRaiseException(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 5) return false;
  const record = error as Record<string, unknown>;
  if (
    record.code === 'P0001' ||
    record.originalCode === 'P0001' ||
    record.sqlState === 'P0001' ||
    (record.code === 'P2010' &&
      typeof record.message === 'string' &&
      record.message.includes('P0001'))
  ) {
    return true;
  }
  return (
    isPgTriggerRaiseException(record.cause, depth + 1) ||
    isPgTriggerRaiseException(record.meta, depth + 1) ||
    isPgTriggerRaiseException(record.driverAdapterError, depth + 1)
  );
}

export function financeError(error: unknown): FinanceActionResult<never> {
  if (error instanceof UnsupportedTransactionKindError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (
    error instanceof FinanceValidationError ||
    error instanceof DocumentValidationError ||
    error instanceof CalendarValidationError
  ) {
    return {
      success: false,
      error: error.message,
      code: (error instanceof FinanceValidationError && error.code) || 'VALIDATION_ERROR',
      fieldErrors: error.fieldErrors,
    };
  }

  if (error instanceof ScopeMismatchError || error instanceof CrossMatterLinkForbiddenError) {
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

  if (error instanceof ExcessAllocationError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof InsufficientAdvanceError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof ImmutablePostedRecordError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof AlreadyPostedError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof AlreadyReversedError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof RefundCapacityExceededError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof OpeningBalanceConflictError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
    };
  }

  if (error instanceof ReversalBlockedError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
      ...(error.blockers ? { blockers: error.blockers } : {}),
    };
  }

  if (
    error instanceof ConcurrencyConflictError ||
    isPgConcurrencyOrDeadlockError(error) ||
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      (error.code === 'P2025' || error.code === 'P2028'))
  ) {
    return {
      success: false,
      error:
        error instanceof ConcurrencyConflictError
          ? error.message
          : 'تعذر إتمام العملية بسبب تعارض تزامن في قاعدة البيانات. يرجى إعادة التحميل والمحاولة مرة أخرى.',
      code: 'CONCURRENCY_CONFLICT',
    };
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    const meta = error.meta as { target?: string[] | string } | undefined;
    const targetStr = Array.isArray(meta?.target)
      ? meta.target.join(',')
      : typeof meta?.target === 'string'
        ? meta.target
        : '';
    if (
      targetStr.includes('reversal_of_id') ||
      error.message.includes('reversal_of_id')
    ) {
      return {
        success: false,
        error: new AlreadyReversedError().message,
        code: 'ALREADY_REVERSED',
      };
    }
    return {
      success: false,
      error: 'تعذر إتمام العملية بسبب تعارض تزامن في قاعدة البيانات. يرجى إعادة التحميل والمحاولة مرة أخرى.',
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
      code: error.code,
    };
  }

  if (error instanceof MatterArchivedError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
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
      error: 'غير مصرح للقيام بهذه العملية المالية.',
      code: 'FORBIDDEN',
    };
  }

  if (isPgTriggerRaiseException(error)) {
    return {
      success: false,
      error: 'تعذر تنفيذ العملية المالية لمخالفة قيود سلامة الدفتر المالي.',
      code: 'CONFLICT',
    };
  }

  return {
    success: false,
    error: 'حدث خطأ غير متوقع أثناء معالجة العملية المالية. حاول مرة أخرى.',
    code: 'INTERNAL_ERROR',
  };
}
