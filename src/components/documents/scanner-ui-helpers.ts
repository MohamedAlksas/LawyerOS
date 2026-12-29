import type { DocumentDTO } from '@/modules/documents/document-types';
import { getScanStatusLabel } from '@/modules/documents/document-types';
import type {
  ScannerColorMode,
  ScannerFaultCode,
  ScannerJobDTO,
  ScannerJobState,
  ScannerPaperSize,
  ScannerRemoteDeviceSummaryDTO,
  ScannerSource,
} from '@/modules/documents/scanner-types';
import type { LinkableDocumentSummary } from '@/modules/scheduling/deadline-types';
import { isAuthRecoveryCode } from '@/components/matters/matter-ui-types';

export const SCANNER_PRIMARY_BUTTON_CLASS =
  'inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-[10px] bg-[#15594B] hover:bg-[#0D473B] text-white text-sm font-semibold transition-colors motion-reduce:transition-none disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2';

export const SCANNER_SECONDARY_BUTTON_CLASS =
  'inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 py-2 rounded-[9px] bg-white hover:bg-[#F7F8F5] text-[#182E2A] border border-[#E1E5DF] text-sm font-medium transition-colors motion-reduce:transition-none disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-1';

export const SCANNER_DANGER_BUTTON_CLASS =
  'inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 py-2 rounded-[9px] bg-white hover:bg-red-50 text-[#A4262C] border border-red-200 text-sm font-medium transition-colors motion-reduce:transition-none disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4262C] focus-visible:ring-offset-1';

export const SCANNER_INPUT_CLASS =
  'w-full max-w-full min-w-0 min-h-[44px] px-3 py-2 text-base bg-white text-[#182E2A] border border-[#6E828C] rounded-[9px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:border-[#15594B] disabled:bg-[#F7F8F5] disabled:opacity-70';

export const SCANNER_CARD_CLASS =
  'bg-white rounded-[12px] border border-[#E1E5DF] min-w-0 max-w-full';

export const SCANNER_MESSAGE_CLASS = 'min-w-0 break-words [overflow-wrap:anywhere]';

export const SCANNER_SOURCE_LABELS_AR: Record<ScannerSource, string> = {
  FLATBED: 'الزجاج المسطح (ورقة واحدة)',
  ADF: 'المغذّي الآلي (ADF)',
};

export const SCANNER_COLOR_MODE_LABELS_AR: Record<ScannerColorMode, string> = {
  COLOR: 'ألوان',
  GRAYSCALE: 'تدرج رمادي',
  MONOCHROME: 'أبيض وأسود',
};

export const SCANNER_PAPER_SIZE_LABELS_AR: Record<ScannerPaperSize, string> = {
  A4: 'A4 (210 × 297 مم)',
  LETTER: 'Letter (216 × 279 مم)',
  LEGAL: 'Legal (216 × 356 مم — ADF فقط)',
};

export const SCANNER_JOB_STATE_LABELS_AR: Record<ScannerJobState, string> = {
  OPEN: 'جلسة مسح جاهزة',
  QUEUED_FOR_HELPER: 'بانتظار استلام كمبيوتر المكتب...',
  AWAITING_CAPTURE_START: 'جارٍ تجهيز الماسح على كمبيوتر المكتب...',
  CAPTURING: 'جارٍ المسح الضوئي...',
  READY_FOR_REVIEW: 'جاهز للمراجعة والاعتماد',
  INTERRUPTED: 'توقف أثناء المسح — يحتاج متابعة',
  FINALIZING: 'جارٍ حفظ المستند...',
  FINALIZED: 'تم حفظ المستند بنجاح',
  CANCELLED: 'تم إلغاء جلسة المسح',
  EXPIRED: 'انتهت مهلة جلسة المسح',
};

export const LIVE_SCANNER_JOB_STATES = new Set<ScannerJobState>([
  'OPEN',
  'QUEUED_FOR_HELPER',
  'AWAITING_CAPTURE_START',
  'CAPTURING',
  'READY_FOR_REVIEW',
  'INTERRUPTED',
  'FINALIZING',
]);

export const REMOTE_ACTIVE_JOB_STATES = new Set<ScannerJobState>([
  'QUEUED_FOR_HELPER',
  'AWAITING_CAPTURE_START',
  'CAPTURING',
]);

export const REMOTE_PC_REQUIRED_NOTE_AR =
  'يجب أن يكون كمبيوتر المكتب المقترن مفتوحاً لتشغيل المسح.';

export interface RemoteHelperStatusMeta {
  kind: 'unpaired' | 'offline' | 'scanner_unavailable' | 'ready';
  labelAr: string;
  detailAr: string;
  badgeClass: string;
}

export function getRemoteHelperStatusMeta(
  remoteDevice: ScannerRemoteDeviceSummaryDTO | null
): RemoteHelperStatusMeta {
  if (!remoteDevice) {
    return {
      kind: 'unpaired',
      labelAr: 'لا يوجد كمبيوتر مقترن',
      detailAr: REMOTE_PC_REQUIRED_NOTE_AR,
      badgeClass: 'bg-slate-100 text-[#182E2A] border-slate-300',
    };
  }
  if (!remoteDevice.helperOnline) {
    return {
      kind: 'offline',
      labelAr: 'برنامج المسح على الكمبيوتر غير متصل',
      detailAr: REMOTE_PC_REQUIRED_NOTE_AR,
      badgeClass: 'bg-red-50 text-[#A4262C] border-red-200',
    };
  }
  if (!remoteDevice.scannerOnline || !remoteDevice.driverAvailable) {
    return {
      kind: 'scanner_unavailable',
      labelAr: 'الماسح غير متاح',
      detailAr: !remoteDevice.driverAvailable
        ? 'تعريف جهاز المسح غير متاح على كمبيوتر المكتب.'
        : 'تأكد من تشغيل جهاز Ricoh Aficio SP 3500SF وتوصيله بكمبيوتر المكتب.',
      badgeClass: 'bg-[#FBF3DF] text-[#805C24] border-[#EACA88]',
    };
  }
  return {
    kind: 'ready',
    labelAr: 'جاهز للمسح',
    detailAr: 'كمبيوتر المكتب والماسح متصلان وجاهزان لاستقبال طلب المسح.',
    badgeClass: 'bg-emerald-50 text-[#15594B] border-emerald-200',
  };
}

export interface ScannerFaultGuidanceAr {
  titleAr: string;
  guidanceAr: string;
  retryable: boolean;
}

export const SCANNER_FAULT_GUIDANCE_AR: Record<ScannerFaultCode, ScannerFaultGuidanceAr> = {
  DEVICE_OFFLINE: {
    titleAr: 'الاسكانر غير متصل حالياً',
    guidanceAr: 'تأكد من تشغيل جهاز Ricoh Aficio SP 3500SF وتوصيله بالشبكة، ثم اضغط تحديث الحالة.',
    retryable: true,
  },
  MISSING_DRIVER: {
    titleAr: 'تعريف الاسكانر غير متاح',
    guidanceAr: 'تعريف الجهاز غير مثبّت أو غير جاهز على جهاز التشغيل. يمكنك متابعة العمل عبر رفع المستند العادي.',
    retryable: false,
  },
  UNPAIRED_DEVICE: {
    titleAr: 'الجهاز غير مقترن بهذه الجلسة',
    guidanceAr: 'اضغط «اقتران الاسكانر» أولاً لربط الجهاز بجلستك الحالية قبل بدء المسح.',
    retryable: true,
  },
  PAPER_JAM: {
    titleAr: 'انحشار ورق أثناء السحب',
    guidanceAr: 'افتح غطاء المغذّي وأخرج الورق المنحشر برفق، ثم راجع الصفحات المسحوبة واضغط إعادة المحاولة.',
    retryable: true,
  },
  DISCONNECT_DURING_TRANSFER: {
    titleAr: 'انقطع الاتصال أثناء نقل الصفحات',
    guidanceAr: 'راجع الصفحات التي وصلت بالفعل وتحقق من الشبكة، ثم اضغط إعادة المحاولة لاستكمال المسح.',
    retryable: true,
  },
  MISSING_PAGE_DROP: {
    titleAr: 'احتمال سقوط صفحة أثناء السحب',
    guidanceAr: 'تأكد من ترقيم الأوراق الأصلية وراجع الفجوات الموضحة أدناه. يمكنك إعادة مسح الورقة أو إضافتها قبل الحفظ.',
    retryable: true,
  },
  OVERSIZED_PAGE: {
    titleAr: 'حجم الصفحة يتجاوز الحد المسموح',
    guidanceAr:
      'جرّب تقسيم المسح الكبير (مثل 20 صفحة) إلى دفعات أصغر من 5 إلى 10 صفحات لكل ملف PDF، أو خفض الدقة إلى 200 أو 300 DPI والتبديل إلى التدرج الرمادي.',
    retryable: true,
  },
  CORRUPT_PAGE_BYTES: {
    titleAr: 'وصلت بيانات صفحة تالفة أو غير صالحة',
    guidanceAr: 'لم تُحفظ الصفحة التالفة. أعد مسح الورقة أو تحقق من توصيل الجهاز.',
    retryable: true,
  },
  UNSUPPORTED_CAPABILITY: {
    titleAr: 'إعداد غير مدعوم على هذا الجهاز',
    guidanceAr: 'اختر إعدادات مدعومة للجهاز (مثال: مقاس Legal عبر ADF فقط، ومسح وجه واحد فقط).',
    retryable: false,
  },
  CANCELLED: {
    titleAr: 'تم إلغاء عملية المسح',
    guidanceAr: 'تم إيقاف المسح وإزالة الصفحات المؤقتة بناءً على طلبك.',
    retryable: false,
  },
  UNSUPPORTED_BROWSER: {
    titleAr: 'المتصفح الحالي لا يدعم هذه الميزة',
    guidanceAr: 'استخدم إصداراً حديثاً من Chrome أو Edge، أو ارفع المستند بالطريقة العادية.',
    retryable: false,
  },
};

const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

export function toArabicDigits(value: number | string): string {
  return String(value).replace(/\d/g, (digit) => ARABIC_INDIC_DIGITS[Number(digit)] ?? digit);
}

export function detectBrowserScanSupport(): { supported: boolean; reasonAr: string | null } {
  if (typeof fetch !== 'function' || typeof AbortController !== 'function') {
    return {
      supported: false,
      reasonAr:
        'هذا المتصفح لا يدعم واجهات الاتصال المطلوبة للمسح الضوئي المباشر (fetch / AbortController). يُرجى استخدام متصفح حديث أو استخدام «رفع مستند للملف».',
    };
  }
  return { supported: true, reasonAr: null };
}

export function mapDocumentDtoToLinkableSummary(doc: DocumentDTO): LinkableDocumentSummary {
  const scanStatus = doc.currentVersion?.scanStatus ?? null;
  return {
    id: doc.id,
    title: doc.title,
    documentType: doc.documentType,
    proceedingId: doc.proceedingId ?? null,
    hearingId: doc.hearingId ?? null,
    currentVersionId: doc.currentVersionId ?? null,
    scanStatus,
    scanStatusLabel: doc.currentVersion?.scanStatusLabel ?? getScanStatusLabel(scanStatus),
  };
}

export function isLikelyAuthExpired(status: number, code?: string | null): boolean {
  return status === 401 || isAuthRecoveryCode(code);
}

export function formatBytesLtr(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isScannerFaultCode(value: string | null | undefined): value is ScannerFaultCode {
  return Boolean(value && value in SCANNER_FAULT_GUIDANCE_AR);
}

export function getFaultGuidanceAr(code?: string | null): ScannerFaultGuidanceAr | null {
  if (isScannerFaultCode(code)) {
    return SCANNER_FAULT_GUIDANCE_AR[code];
  }
  return null;
}

export function getRemoteProgressMessageAr(job: ScannerJobDTO, scanAll = false): string {
  if (job.state === 'QUEUED_FOR_HELPER' || job.state === 'AWAITING_CAPTURE_START') {
    return SCANNER_JOB_STATE_LABELS_AR[job.state];
  }
  const captured = job.remoteBatch?.capturedCount ?? 0;
  if (scanAll) {
    return `جارٍ نقل الصفحات (تم استلام ${toArabicDigits(captured)})...`;
  }
  const expected = job.remoteBatch?.expectedCount ?? 0;
  if (expected > 0) {
    return `جارٍ نقل الصفحات (${toArabicDigits(captured)} من ${toArabicDigits(expected)})...`;
  }
  return 'جارٍ نقل الصفحات...';
}
