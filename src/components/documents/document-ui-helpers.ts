import {
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_DOCUMENT_MIMES,
  DOCUMENT_TYPE_LABELS_AR,
  DOWNLOAD_DEVICE_RETENTION_NOTICE_AR,
  DocumentActionResult,
  DocumentOriginalPresence,
  DocumentScanStatus,
  DocumentSensitivity,
  DocumentType,
  MAX_DOCUMENT_BYTES,
  UNSCANNED_POLICY_DETAIL_AR,
  UNSCANNED_POLICY_NOTICE_AR,
} from '@/modules/documents/document-types';
import { formatCairoInstantArabic } from '@/lib/cairo-date';

export {
  DOCUMENT_TYPE_LABELS_AR,
  DOWNLOAD_DEVICE_RETENTION_NOTICE_AR,
  MAX_DOCUMENT_BYTES,
  UNSCANNED_POLICY_DETAIL_AR,
  UNSCANNED_POLICY_NOTICE_AR,
  formatCairoInstantArabic,
};

export interface SelectablePartyOption {
  id: string;
  name: string;
  kind: string;
}

export const DOCUMENT_INPUT_CLASS =
  'w-full max-w-full min-w-0 min-h-[44px] px-3 py-2 text-base bg-white text-[#182E2A] border border-[#6E828C] rounded-[9px] focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:border-[#15594B] disabled:bg-[#F7F8F5] disabled:opacity-70';
export const DOCUMENT_MESSAGE_CLASS = 'min-w-0 break-words [overflow-wrap:anywhere]';
export const DOCUMENT_FIELD_ERROR_CLASS = `text-xs text-[#A4262C] mt-1 font-medium ${DOCUMENT_MESSAGE_CLASS}`;

export const DOCUMENT_SESSION_EXPIRED_MESSAGE =
  'انتهت الجلسة. البيانات لم تُحفظ، يرجى إعادة تسجيل الدخول والمحاولة.';
export const DOCUMENT_NETWORK_ERROR_MESSAGE = 'الاتصال انقطع، البيانات لسه ما اتحفظتش';
export const DOCUMENT_SIZE_EXCEEDED_MESSAGE =
  'حجم الملف يتجاوز الحد الأقصى المسموح به (25 ميجابايت).';

export const RETRYABLE_UPLOAD_CONFLICT_CODES = new Set<string>([
  'CONCURRENCY_CONFLICT',
  'IDEMPOTENCY_CONCURRENT_CONFLICT',
]);

export type DocumentFailureBody = Extract<DocumentActionResult<unknown>, { success: false }>;

/** Conflicts and server/session faults keep the attempt (and its idempotency keys) for a safe replay. */
export function classifyUploadFailure(
  httpStatus: number,
  body: DocumentFailureBody | null,
  fallback: string
): { status: 'INCOMPLETE' | 'REJECTED'; message: string; isConcurrencyConflict: boolean } {
  const message = body?.error ?? fallback;
  if (httpStatus === 401) {
    return {
      status: 'INCOMPLETE',
      message: DOCUMENT_SESSION_EXPIRED_MESSAGE,
      isConcurrencyConflict: false,
    };
  }
  if (httpStatus === 409 && body && RETRYABLE_UPLOAD_CONFLICT_CODES.has(body.code)) {
    return {
      status: 'INCOMPLETE',
      message,
      isConcurrencyConflict: body.code === 'CONCURRENCY_CONFLICT',
    };
  }
  if (httpStatus >= 500 && body?.code !== 'SCAN_POLICY_UNAVAILABLE') {
    return { status: 'INCOMPLETE', message, isConcurrencyConflict: false };
  }
  if (httpStatus === 413) {
    return {
      status: 'REJECTED',
      message: DOCUMENT_SIZE_EXCEEDED_MESSAGE,
      isConcurrencyConflict: false,
    };
  }
  return { status: 'REJECTED', message, isConcurrencyConflict: false };
}

export const DOCUMENT_TYPE_OPTIONS: Array<{ value: DocumentType; label: string }> = (
  Object.entries(DOCUMENT_TYPE_LABELS_AR) as Array<[DocumentType, string]>
).map(([value, label]) => ({ value, label }));

export const ORIGINAL_PRESENCE_LABELS: Record<DocumentOriginalPresence, string> = {
  YES: 'موجود بالمكتب',
  NO: 'غير موجود بالمكتب',
  UNKNOWN: 'غير معروف',
};

export const ORIGINAL_PRESENCE_OPTIONS: Array<{
  value: DocumentOriginalPresence;
  label: string;
}> = (['UNKNOWN', 'YES', 'NO'] as const).map((value) => ({
  value,
  label: ORIGINAL_PRESENCE_LABELS[value],
}));

export const SENSITIVITY_LABELS: Record<DocumentSensitivity, string> = {
  CONFIDENTIAL: 'سري',
  RESTRICTED: 'سري مقيد للغاية',
};

export const SENSITIVITY_OPTIONS: Array<{ value: DocumentSensitivity; label: string }> = [
  { value: 'CONFIDENTIAL', label: 'سري (الوضع الافتراضي للمستندات الخاصة)' },
  { value: 'RESTRICTED', label: 'سري مقيد للغاية' },
];

export const SENSITIVITY_BADGE_CLASSES: Record<DocumentSensitivity, string> = {
  CONFIDENTIAL: 'bg-sky-50 text-[#15594B] border-sky-200',
  RESTRICTED: 'bg-red-50 text-[#A4262C] border-red-200',
};

export type QueueUploadStatus =
  | 'QUEUED'
  | 'UPLOADING'
  | 'VALIDATING'
  | 'READY'
  | 'REJECTED'
  | 'INCOMPLETE'
  | 'DUPLICATE_WARNING'
  | 'CANCELLED';

export const QUEUE_STATUS_META: Record<
  QueueUploadStatus,
  { label: string; badgeClass: string }
> = {
  QUEUED: {
    label: 'في قائمة الانتظار',
    badgeClass: 'bg-slate-100 text-[#182E2A] border-slate-300',
  },
  UPLOADING: {
    label: 'بيترفع',
    badgeClass: 'bg-sky-50 text-[#15594B] border-sky-300',
  },
  VALIDATING: {
    label: 'جاري التحقق من الملف',
    badgeClass: 'bg-[#FBF3DF] text-[#805C24] border-[#EACA88]',
  },
  READY: {
    label: 'جاهز',
    badgeClass: 'bg-emerald-50 text-[#206452] border-emerald-300',
  },
  REJECTED: {
    label: 'مرفوض',
    badgeClass: 'bg-red-50 text-[#A4262C] border-red-300',
  },
  INCOMPLETE: {
    label: 'الرفع غير مكتمل',
    badgeClass: 'bg-red-50 text-[#A4262C] border-red-300',
  },
  DUPLICATE_WARNING: {
    label: 'تنبيه: هذا الملف موجود بالفعل',
    badgeClass: 'bg-[#FBF3DF] text-[#805C24] border-[#EACA88]',
  },
  CANCELLED: {
    label: 'تم الإلغاء',
    badgeClass: 'bg-stone-100 text-stone-700 border-stone-300',
  },
};

export const SCAN_STATUS_BADGE_CLASSES: Record<DocumentScanStatus, string> = {
  NOT_SCANNED_POLICY: 'bg-[#FBF3DF] text-[#805C24] border-[#EACA88]',
  CLEAN: 'bg-emerald-50 text-[#206452] border-emerald-300',
  PENDING: 'bg-sky-50 text-[#15594B] border-sky-300',
  INFECTED: 'bg-red-50 text-[#A4262C] border-red-300',
  FAILED: 'bg-red-50 text-[#A4262C] border-red-300',
  TIMEOUT: 'bg-red-50 text-[#A4262C] border-red-300',
  STALE_DEFINITIONS: 'bg-red-50 text-[#A4262C] border-red-300',
};

const ERROR_SCAN_STATUS_LABELS = new Set([
  'مرفوض أمنياً',
  'فشل الفحص',
  'انتهت مهلة الفحص',
  'تعريفات الفحص قديمة',
  'غير جاهز',
]);

export function getScanStatusBadgeClassFromLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed === 'تم الفحص — سليم' || trimmed === 'مفحوص وسليم' || trimmed === 'نظيف') {
    return SCAN_STATUS_BADGE_CLASSES.CLEAN;
  }
  if (trimmed === 'بانتظار الفحص' || trimmed === 'قيد الفحص') {
    return SCAN_STATUS_BADGE_CLASSES.PENDING;
  }
  if (
    ERROR_SCAN_STATUS_LABELS.has(trimmed) ||
    trimmed.startsWith('مرفوض') ||
    trimmed.startsWith('فشل') ||
    trimmed.startsWith('انتهت مهلة')
  ) {
    return SCAN_STATUS_BADGE_CLASSES.INFECTED;
  }
  if (trimmed === UNSCANNED_POLICY_NOTICE_AR || trimmed.includes('لم يُفحص')) {
    return SCAN_STATUS_BADGE_CLASSES.NOT_SCANNED_POLICY;
  }
  return SCAN_STATUS_BADGE_CLASSES.PENDING;
}

/**
 * Everyday list views and linked document chips only surface a scan-status badge
 * when a document is NOT under the normal initial deferred policy (ADR 0003) and
 * NOT cleanly scanned — i.e., pending, rejected/infected, failed, timeout, stale,
 * or missing version status. Full ADR 0003 status stays visible inside Document Detail
 * and Operations Status.
 */
export function shouldShowEverydayScanAlert(
  scanStatus: DocumentScanStatus | null | undefined
): boolean {
  return scanStatus !== 'NOT_SCANNED_POLICY' && scanStatus !== 'CLEAN';
}

export function getLinkableDocumentScanBadgeClass(doc?: {
  scanStatus?: DocumentScanStatus | null;
  scanStatusLabel?: string;
} | null): string {
  if (!doc) return SCAN_STATUS_BADGE_CLASSES.PENDING;
  if (doc.scanStatus && doc.scanStatus in SCAN_STATUS_BADGE_CLASSES) {
    return SCAN_STATUS_BADGE_CLASSES[doc.scanStatus];
  }
  if (doc.scanStatusLabel) {
    return getScanStatusBadgeClassFromLabel(doc.scanStatusLabel);
  }
  return SCAN_STATUS_BADGE_CLASSES.PENDING;
}

export function formatFileSizeArabic(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 بايت';
  if (bytes < 1024) return `${bytes} بايت`;
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} كيلوبايت`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} ميجابايت`;
}

export const MAX_DOCUMENT_TITLE_LENGTH = 200;

export function clampTitle(value: string): string {
  return value.slice(0, MAX_DOCUMENT_TITLE_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trim();
}

export function suggestTitleFromFilename(filename: string): string {
  const withoutExt = filename.replace(/\.[^./\\]+$/, '');
  const cleaned = withoutExt.replace(/_+/g, ' ').trim();
  return clampTitle(cleaned || filename.trim()) || 'مستند جديد';
}

const LEGACY_MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
};

export function resolveDeclaredMime(file: File): string {
  const explicit = file.type?.split(';')[0]?.trim().toLowerCase();
  if (explicit && explicit !== 'application/octet-stream') {
    return LEGACY_MIME_ALIASES[explicit] ?? explicit;
  }
  const lower = file.name.trim().toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

const EXTENSION_EXPECTED_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

/** Returns an Arabic rejection reason, or null when the file may be sent to the server. */
export function validateClientFile(file: File): string | null {
  if (file.size === 0) return 'الملف فارغ (0 بايت) ولا يمكن رفعه.';
  if (file.size > MAX_DOCUMENT_BYTES) {
    return 'حجم الملف يتجاوز الحد الأقصى المسموح به (25 ميجابايت).';
  }
  const lower = file.name.trim().toLowerCase();
  const matchedExt = ALLOWED_DOCUMENT_EXTENSIONS.find((ext) => lower.endsWith(ext));
  const dotIdx = lower.lastIndexOf('.');
  if (!matchedExt || dotIdx <= 0) {
    return 'صيغة الملف غير مسموحة. الصيغ المسموحة: PDF أو JPEG أو PNG.';
  }
  const declared = resolveDeclaredMime(file);
  const mimeAllowed = (ALLOWED_DOCUMENT_MIMES as readonly string[]).includes(declared);
  if (!mimeAllowed || EXTENSION_EXPECTED_MIME[matchedExt] !== declared) {
    return 'صيغة الملف لا تطابق امتداده أو غير مسموحة (المسموح: PDF أو JPEG أو PNG).';
  }
  return null;
}

export function isPreviewableImageFile(file: File): boolean {
  const mime = resolveDeclaredMime(file);
  return mime === 'image/jpeg' || mime === 'image/png';
}

export function isPdfFile(file: File): boolean {
  return resolveDeclaredMime(file) === 'application/pdf';
}

export interface UploadContentResponse {
  ok: boolean;
  status: number;
  body: DocumentActionResult<unknown> | null;
}

/**
 * Uploads raw file bytes via PUT using XMLHttpRequest so browsers expose real
 * `upload.onprogress` percentages while preserving AbortSignal and timeout behavior.
 * When `event.lengthComputable` is false, reports `null` (indeterminate).
 */
export function putFileWithProgress(params: {
  url: string;
  contentType: string;
  file: File;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (percent: number | null) => void;
}): Promise<UploadContentResponse> {
  if (params.signal?.aborted) {
    return Promise.reject(new DOMException('Upload aborted', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    let terminalReason: 'timeout' | 'abort' | null = null;
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;

    const cleanup = () => {
      if (timeoutId !== null) {
        globalThis.clearTimeout(timeoutId);
        timeoutId = null;
      }
      params.signal?.removeEventListener('abort', onAbort);
      xhr.onload = null;
      xhr.onerror = null;
      xhr.onabort = null;
      xhr.ontimeout = null;
      if (xhr.upload) {
        xhr.upload.onprogress = null;
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const abortQuietly = () => {
      try {
        xhr.abort();
      } catch {
        // Ignore abort race after settlement
      }
    };

    const onAbort = () => {
      if (settled) return;
      terminalReason = 'abort';
      // Settle with AbortError BEFORE calling xhr.abort() so synchronous abort events cannot misclassify
      fail(new DOMException('Upload aborted', 'AbortError'));
      abortQuietly();
    };

    const onTimeout = () => {
      if (settled) return;
      terminalReason = 'timeout';
      // Settle with TimeoutError BEFORE calling xhr.abort() so synchronous abort events cannot misclassify
      fail(new DOMException('Upload timed out', 'TimeoutError'));
      abortQuietly();
    };

    params.signal?.addEventListener('abort', onAbort, { once: true });

    if (typeof params.timeoutMs === 'number' && params.timeoutMs > 0) {
      timeoutId = globalThis.setTimeout(onTimeout, params.timeoutMs);
    }

    try {
      xhr.open('PUT', params.url, true);
      xhr.setRequestHeader('Content-Type', params.contentType);
      if (typeof params.timeoutMs === 'number' && params.timeoutMs > 0) {
        try {
          xhr.timeout = params.timeoutMs;
        } catch {
          // Ignore environments where xhr.timeout is read-only
        }
      }

      if (xhr.upload) {
        xhr.upload.onprogress = (event) => {
          if (settled || !params.onProgress) return;
          if (event.lengthComputable && event.total > 0) {
            const pct = Math.min(100, Math.max(0, Math.round((event.loaded / event.total) * 100)));
            params.onProgress(pct);
          } else {
            params.onProgress(null);
          }
        };
      }

      xhr.onload = () => {
        if (settled) return;
        settled = true;
        cleanup();
        let parsed: DocumentActionResult<unknown> | null = null;
        try {
          parsed = xhr.responseText ? (JSON.parse(xhr.responseText) as DocumentActionResult<unknown>) : null;
        } catch {
          parsed = null;
        }
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          body: parsed,
        });
      };

      xhr.onerror = () => {
        fail(new Error('Network error during upload'));
      };

      xhr.ontimeout = onTimeout;

      xhr.onabort = () => {
        if (terminalReason === 'timeout') {
          fail(new DOMException('Upload timed out', 'TimeoutError'));
        } else {
          fail(new DOMException('Upload aborted', 'AbortError'));
        }
      };

      xhr.send(params.file);
    } catch (err) {
      fail(err instanceof Error ? err : new Error('Failed to start upload'));
    }
  });
}
