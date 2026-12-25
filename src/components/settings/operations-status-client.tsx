'use client';

import React, { useState, useCallback } from 'react';
import type {
  AuthorizedOperationalStatus,
  BackupHealthStatus,
  BackupReasonCode,
  DiskHealthStatus,
  OperationalOverallStatus,
  WorkerErrorCode,
  WorkerHeartbeatStatus,
} from '@/modules/operations/ops-health';
import { formatCairoInstantArabic } from '@/lib/cairo-date';
import {
  IconCheck,
  IconClock,
  IconRefresh,
  IconShield,
  IconWarning,
} from '@/components/stitch-icons';

type BadgeTone = 'healthy' | 'warning' | 'critical' | 'unknown' | 'restore';

function StatusBadge({
  tone,
  label,
  code,
  testId,
}: {
  tone: BadgeTone;
  label: string;
  code?: string;
  testId?: string;
}) {
  const styles: Record<BadgeTone, string> = {
    healthy: 'text-[#206452] bg-[#E8F5F0] border-[#B6DFD0]',
    warning: 'text-[#805C24] bg-[#FFF4E5] border-[#F2D09B]',
    critical: 'text-[#A4262C] bg-red-50 border-red-200',
    unknown: 'text-[#586B65] bg-[#F7F8F5] border-[#E1E5DF]',
    restore: 'text-[#805C24] bg-[#FFF4E5] border-[#F2D09B]',
  };

  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[9px] border text-xs font-bold whitespace-normal break-words max-w-full ${styles[tone]}`}
    >
      {tone === 'healthy' && <IconCheck className="w-3.5 h-3.5 shrink-0" />}
      {(tone === 'warning' || tone === 'critical') && (
        <IconWarning className="w-3.5 h-3.5 shrink-0" />
      )}
      {tone === 'unknown' && <IconClock className="w-3.5 h-3.5 shrink-0" />}
      {tone === 'restore' && <IconShield className="w-3.5 h-3.5 shrink-0" />}
      <span className="min-w-0 break-words">
        {label}
        {code ? (
          <>
            {' '}
            <bdi dir="ltr" className="font-mono">
              ({code})
            </bdi>
          </>
        ) : null}
      </span>
    </span>
  );
}

function overallBadge(status: OperationalOverallStatus): { tone: BadgeTone; label: string } {
  switch (status) {
    case 'ok':
      return { tone: 'healthy', label: 'سليم' };
    case 'degraded':
      return { tone: 'warning', label: 'تحذير' };
    case 'critical':
      return { tone: 'critical', label: 'حرج' };
  }
}

function workerBadge(status: WorkerHeartbeatStatus): { tone: BadgeTone; label: string } {
  switch (status) {
    case 'healthy':
      return { tone: 'healthy', label: 'سليم' };
    case 'degraded':
      return { tone: 'warning', label: 'تحذير' };
    case 'stale':
      return { tone: 'critical', label: 'حرج — نبضة متأخرة' };
    case 'restore_mode':
      return { tone: 'restore', label: 'وضع الاستعادة' };
    case 'unknown':
      return { tone: 'unknown', label: 'غير معروف' };
  }
}

function workerErrorDetails(code: WorkerErrorCode): string {
  switch (code) {
    case 'DATABASE_UNAVAILABLE':
      return 'تعذر الاتصال بقاعدة البيانات أثناء تنفيذ دورة عامل الخلفية.';
    case 'DATABASE_TIMEOUT':
      return 'انتهت مهلة الاستعلام من قاعدة البيانات أثناء عمل عامل الخلفية.';
    case 'STORAGE_IO_ERROR':
      return 'حدث خطأ في قراءة أو كتابة ملفات التخزين على الخادم.';
    case 'EXPORT_RENDER_ERROR':
      return 'تعذر تجهيز أو توليد ملف التصدير المطلوب.';
    case 'PDF_ENGINE_ERROR':
      return 'تعذر تشغيل أو إتمام مهمة محرك طباعة ملفات PDF.';
    case 'REMINDER_TICK_ERROR':
      return 'تعذر تنفيذ دورة فحص وإرسال التذكيرات.';
    case 'CONFIGURATION_ERROR':
      return 'يوجد نقص أو خطأ في إعدادات بيئة التشغيل الخاصة بعامل الخلفية.';
    case 'WORKER_TICK_FAILED':
      return 'فشلت دورة التنفيذ الأخيرة لعامل الخلفية؛ يرجى مراجعة سجلات الخادم.';
  }
}

function backupBadge(
  status: BackupHealthStatus,
  reasonCode: BackupReasonCode
): { tone: BadgeTone; label: string; detail: string } {
  switch (reasonCode) {
    case 'NOT_CONFIGURED':
      return {
        tone: 'unknown',
        label: 'غير مهيأ',
        detail: 'مسار مؤشر النسخ الاحتياطي غير مضبوط بعد (قبل تفعيل T19).',
      };
    case 'MARKER_MISSING':
      return {
        tone: 'unknown',
        label: 'بانتظار أول نسخة',
        detail: 'مسار المؤشر مضبوط، ولكن لم يُكتب ملف مؤشر النسخ الاحتياطي بعد (قبل أول تشغيل في T19).',
      };
    case 'MARKER_UNREADABLE':
      return {
        tone: 'critical',
        label: 'حرج — تعذر القراءة',
        detail: 'تعذر قراءة ملف مؤشر النسخ الاحتياطي بسبب صلاحيات الملف على الخادم.',
      };
    case 'MARKER_INVALID':
      return {
        tone: 'critical',
        label: 'حرج — بيانات غير صالحة',
        detail: 'محتوى ملف مؤشر النسخ الاحتياطي تالف أو لا يطابق الصيغة المعتمدة.',
      };
    case 'FUTURE_TIMESTAMP':
      return {
        tone: 'critical',
        label: 'حرج — بيانات غير صالحة',
        detail: 'يحتوي ملف مؤشر النسخ الاحتياطي على طابع زمني مستقبلي غير صالح.',
      };
    case 'LAST_ATTEMPT_FAILED':
      return {
        tone: 'critical',
        label: 'حرج',
        detail: 'فشلت محاولة النسخ الاحتياطي الأخيرة.',
      };
    case 'NO_HEALTHY_BACKUP':
      return {
        tone: 'critical',
        label: 'حرج',
        detail: 'لا توجد نسخة احتياطية سليمة مسجلة.',
      };
    case 'BACKUP_OVERDUE_24H':
      return {
        tone: 'warning',
        label: 'تحذير',
        detail: 'تجاوز عمر آخر نسخة احتياطية سليمة حد 24 ساعة.',
      };
    case 'OK':
      if (status === 'healthy') {
        return {
          tone: 'healthy',
          label: 'سليم',
          detail: 'آخر نسخة احتياطية سليمة ضمن حد 24 ساعة.',
        };
      }
      return {
        tone: 'unknown',
        label: 'غير معروف',
        detail: 'حالة النسخ الاحتياطي غير معروفة.',
      };
  }
}

function diskBadge(status: DiskHealthStatus): { tone: BadgeTone; label: string } {
  switch (status) {
    case 'ok':
      return { tone: 'healthy', label: 'سليم' };
    case 'warning':
      return { tone: 'warning', label: 'تحذير' };
    case 'urgent':
      return { tone: 'critical', label: 'حرج' };
    case 'unknown':
      return { tone: 'unknown', label: 'غير معروف' };
  }
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return 'غير معروف';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(2)} ${units[unitIndex]}`;
}

function formatVolumeName(label: string): string {
  if (label === 'private-storage') return 'مجلد المستندات الخاص';
  if (label === 'backup-state') return 'مسار حالة النسخ الاحتياطي';
  return label;
}

function formatInstantPair(iso: string | null) {
  if (!iso) {
    return <span className="text-[#586B65]">غير متوفر</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
      <span className="text-[#182E2A] font-medium">{formatCairoInstantArabic(iso)}</span>
      <bdi dir="ltr" className="text-xs font-mono text-[#586B65] break-all">
        ({iso})
      </bdi>
    </span>
  );
}

export function OperationsStatusClient({
  initialStatus,
}: {
  initialStatus: AuthorizedOperationalStatus;
}) {
  const [status, setStatus] = useState<AuthorizedOperationalStatus>(initialStatus);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>('');

  const handleRefresh = useCallback(async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    setRefreshError(null);
    setLiveAnnouncement('جارٍ تحديث حالة التشغيل...');

    try {
      const response = await fetch('/api/operations/status', {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-store',
        },
      });

      if (!response.ok) {
        let message = 'تعذر تحديث حالة التشغيل من الخادم.';
        try {
          const payload = (await response.json()) as { error?: { message?: string } };
          if (payload?.error?.message) {
            message = payload.error.message;
          }
        } catch {
          // keep default Arabic error message
        }
        setRefreshError(message);
        setLiveAnnouncement(message);
        return;
      }

      const nextStatus = (await response.json()) as AuthorizedOperationalStatus;
      setStatus(nextStatus);
      setLiveAnnouncement(`تم تحديث الحالة التشغيلية عند ${nextStatus.cairoFormatted}`);
    } catch {
      const message = 'تعذر الاتصال بالخادم لتحديث حالة التشغيل. يرجى التحقق من الشبكة والمحاولة مجدداً.';
      setRefreshError(message);
      setLiveAnnouncement(message);
    } finally {
      setIsRefreshing(false);
    }
  }, [isRefreshing]);

  const overall = overallBadge(status.operationalStatus);
  const worker = workerBadge(status.worker.status);
  const backup = backupBadge(status.backup.status, status.backup.reasonCode);
  const disk = diskBadge(status.disk.status);
  const isRestoreModeActive = status.restoreMode || status.worker.restoreMode;
  const isMaintenanceGateActive = Boolean(status.maintenanceGate?.active);
  const lastVerifiedBackup = status.lastVerifiedBackup ?? null;
  const lastRestoreDrill = status.lastRestoreDrill ?? null;

  function formatDurationSeconds(seconds: number | null): string {
    if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return 'غير متوفر';
    if (seconds < 60) return `${Math.round(seconds)} ثانية`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} دقيقة`;
    return `${(seconds / 3600).toFixed(2)} ساعة`;
  }

  function drillStatusBadge(drillStatus: 'VERIFIED' | 'FAILED' | 'REJECTED'): {
    tone: BadgeTone;
    label: string;
    code: string;
  } {
    switch (drillStatus) {
      case 'VERIFIED':
        return { tone: 'healthy', label: 'موثقة', code: 'VERIFIED' };
      case 'FAILED':
        return { tone: 'critical', label: 'فاشلة', code: 'FAILED' };
      case 'REJECTED':
        return { tone: 'critical', label: 'مرفوضة', code: 'REJECTED' };
    }
  }

  function targetAttainmentBadge(met: boolean | null): { tone: BadgeTone; label: string } {
    if (met === true) {
      return { tone: 'healthy', label: 'ضمن الهدف' };
    }
    if (met === false) {
      return { tone: 'warning', label: 'تجاوز الهدف' };
    }
    return { tone: 'unknown', label: 'غير مقيس' };
  }

  function formatTargetThresholdArabic(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return 'غير محدد';
    if (seconds % 3600 === 0) {
      const hours = seconds / 3600;
      if (hours === 1) return 'ساعة واحدة';
      if (hours === 2) return 'ساعتين';
      if (hours >= 3 && hours <= 10) return `${hours} ساعات`;
      return `${hours} ساعة`;
    }
    return formatDurationSeconds(seconds);
  }

  return (
    <div className="space-y-6 min-w-0" dir="rtl" lang="ar-EG">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      {refreshError && (
        <div
          role="alert"
          data-testid="ops-refresh-error"
          className="p-4 rounded-[9px] border border-red-200 bg-red-50 text-[#A4262C] flex items-start gap-2.5 text-sm min-w-0"
        >
          <IconWarning className="w-5 h-5 shrink-0 mt-0.5" />
          <div className="min-w-0 break-words">
            <p className="font-bold">تعذر تحديث الحالة</p>
            <p className="mt-0.5">{refreshError}</p>
          </div>
        </div>
      )}

      {isRestoreModeActive && (
        <div
          role="status"
          data-testid="ops-restore-mode-banner"
          className="p-4 rounded-[9px] border border-[#F2D09B] bg-[#FFF4E5] text-[#805C24] flex items-start gap-2.5 text-sm min-w-0"
        >
          <IconShield className="w-5 h-5 shrink-0 mt-0.5" />
          <div className="min-w-0 break-words space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold">وضع الاستعادة نشط</span>
              <bdi dir="ltr" className="font-mono text-xs font-bold px-1.5 py-0.5 rounded bg-white/80 border border-[#F2D09B]">
                RESTORE_MODE
              </bdi>
            </div>
            <p>
              الخادم أو عامل الخلفية في وضع الصيانة والاستعادة. يتم إيقاف الإرسال التلقائي للتنبيهات أثناء هذه الحالة.
            </p>
          </div>
        </div>
      )}

      {isMaintenanceGateActive && (
        <div
          role="status"
          data-testid="ops-maintenance-gate-banner"
          className="p-4 rounded-[9px] border border-[#F2D09B] bg-[#FFF4E5] text-[#805C24] flex items-start gap-2.5 text-sm min-w-0"
        >
          <IconClock className="w-5 h-5 shrink-0 mt-0.5" />
          <div className="min-w-0 break-words space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold">نافذة صيانة النسخ الاحتياطي نشطة</span>
              <bdi dir="ltr" className="font-mono text-xs font-bold px-1.5 py-0.5 rounded bg-white/80 border border-[#F2D09B]">
                BACKUP_MAINTENANCE_ACTIVE
              </bdi>
            </div>
            <p>
              تتم حالياً عملية أخذ نسخة احتياطية متسقة. تُؤجَّل عمليات الكتابة مؤقتاً وتعود تلقائياً بعد تثبيت النسخ المطلوبة أو انتهاء المهلة.
            </p>
            {status.maintenanceGate?.expiresAt && (
              <p className="text-xs">
                نهاية المهلة القصوى: {formatInstantPair(status.maintenanceGate.expiresAt)}
              </p>
            )}
          </div>
        </div>
      )}

      {/* 1. ملخص الحالة التشغيلية وآخر وقت فحص */}
      <section
        aria-labelledby="ops-summary-heading"
        data-testid="ops-summary-section"
        className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-4 min-w-0"
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-[#E1E5DF] min-w-0">
          <div className="space-y-1.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 id="ops-summary-heading" className="text-lg font-bold text-[#182E2A]">
                ملخص الحالة التشغيلية
              </h2>
              <StatusBadge
                tone={overall.tone}
                label={overall.label}
                testId="ops-overall-badge"
              />
              {isRestoreModeActive && (
                <StatusBadge
                  tone="restore"
                  label="وضع الاستعادة (RESTORE_MODE)"
                  testId="ops-restore-badge"
                />
              )}
            </div>
            <p className="text-xs text-[#586B65] break-words">
              تُعرض هذه البيانات للمراقبة فقط بدون أي محتوى سري للموكلين أو القضايا.
            </p>
          </div>

          <button
            type="button"
            data-testid="ops-refresh-button"
            onClick={() => void handleRefresh()}
            disabled={isRefreshing}
            aria-busy={isRefreshing}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] min-w-[44px] rounded-[9px] bg-[#15594B] hover:bg-[#0E4338] disabled:opacity-60 text-white text-sm font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-[#15594B] focus:ring-offset-2 self-start sm:self-auto shrink-0"
          >
            <IconRefresh className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>{isRefreshing ? 'جارٍ التحديث...' : 'تحديث الحالة'}</span>
          </button>
        </div>

        <dl className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm min-w-0">
          <div className="space-y-1 min-w-0">
            <dt className="text-xs font-medium text-[#586B65]">آخر وقت فحص (توقيت القاهرة)</dt>
            <dd className="text-[#182E2A] font-medium break-words" data-testid="ops-cairo-time">
              {status.cairoFormatted}{' '}
              <bdi dir="ltr" className="text-xs font-mono text-[#586B65]">
                ({status.timezone})
              </bdi>
            </dd>
          </div>

          <div className="space-y-1 min-w-0">
            <dt className="text-xs font-medium text-[#586B65]">الطابع الزمني العالمي (UTC)</dt>
            <dd className="text-[#182E2A] break-all" data-testid="ops-utc-time">
              <bdi dir="ltr" className="font-mono text-xs">
                {status.observedAtUtc}
              </bdi>
            </dd>
          </div>

          <div className="space-y-1 min-w-0">
            <dt className="text-xs font-medium text-[#586B65]">إصدار التطبيق</dt>
            <dd className="text-[#182E2A]">
              {status.releaseVersion ? (
                <bdi dir="ltr" className="font-mono text-xs break-all">
                  {status.releaseVersion}
                </bdi>
              ) : (
                <span className="text-[#586B65]">غير محدد</span>
              )}
            </dd>
          </div>

          <div className="space-y-1 min-w-0">
            <dt className="text-xs font-medium text-[#586B65]">مدة تشغيل الخادم وإرسال التنبيهات</dt>
            <dd className="text-[#182E2A] flex flex-wrap items-center gap-2">
              <span>
                مدة التشغيل:{' '}
                <bdi dir="ltr" className="font-mono text-xs">
                  {status.runtime.uptimeSeconds}s
                </bdi>
              </span>
              <span aria-hidden="true" className="text-[#E1E5DF]">•</span>
              <span>
                إرسال التذكيرات:{' '}
                {status.reminderDispatchDisabled ? 'معطّل بالبيئة' : 'مفعّل'}
              </span>
            </dd>
          </div>
        </dl>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 min-w-0">
        {/* 2. قاعدة البيانات وجاهزية الاتصال */}
        <section
          aria-labelledby="ops-db-heading"
          data-testid="ops-database-section"
          className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-4 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF]">
            <h2 id="ops-db-heading" className="text-base font-bold text-[#182E2A]">
              قاعدة البيانات وجاهزية الاتصال
            </h2>
            <StatusBadge
              tone={status.database.status === 'connected' ? 'healthy' : 'critical'}
              label={status.database.status === 'connected' ? 'سليم — متصلة' : 'حرج — غير متصلة'}
              testId="ops-db-badge"
            />
          </div>

          <dl className="space-y-3 text-sm min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-[#586B65]">حالة الاتصال</dt>
              <dd className="font-medium text-[#182E2A]">
                {status.database.status === 'connected' ? 'متصلة وتستجيب' : 'تعذر الاتصال بقاعدة البيانات'}
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-[#586B65]">زمن الاستجابة</dt>
              <dd className="font-medium text-[#182E2A]">
                {status.database.latencyMs !== null ? (
                  <bdi dir="ltr" className="font-mono text-xs">
                    {status.database.latencyMs} ms
                  </bdi>
                ) : (
                  <span className="text-[#586B65]">غير متوفر</span>
                )}
              </dd>
            </div>
          </dl>
        </section>

        {/* 3. عامل الخلفية (Worker Heartbeat) */}
        <section
          aria-labelledby="ops-worker-heading"
          data-testid="ops-worker-section"
          className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-4 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF]">
            <h2 id="ops-worker-heading" className="text-base font-bold text-[#182E2A]">
              عامل الخلفية (<bdi dir="ltr">Worker Heartbeat</bdi>)
            </h2>
            <StatusBadge tone={worker.tone} label={worker.label} testId="ops-worker-badge" />
          </div>

          <dl className="space-y-3 text-sm min-w-0">
            <div className="space-y-1 min-w-0">
              <dt className="text-xs text-[#586B65]">آخر دورة فحص</dt>
              <dd className="break-words">{formatInstantPair(status.worker.lastPollAt)}</dd>
            </div>
            <div className="space-y-1 min-w-0">
              <dt className="text-xs text-[#586B65]">آخر نجاح</dt>
              <dd className="break-words">{formatInstantPair(status.worker.lastSuccessAt)}</dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-[#586B65]">عمر النبضة / مهلة التقادم</dt>
              <dd className="text-[#182E2A]">
                {status.worker.ageSeconds !== null ? (
                  <bdi dir="ltr" className="font-mono text-xs">
                    {status.worker.ageSeconds}s / {status.worker.staleThresholdSeconds}s
                  </bdi>
                ) : (
                  <span className="text-[#586B65]">
                    غير متوفر (المهلة{' '}
                    <bdi dir="ltr" className="font-mono text-xs">
                      {status.worker.staleThresholdSeconds}s
                    </bdi>
                    )
                  </span>
                )}
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-[#586B65]">
                حالة <bdi dir="ltr">RESTORE_MODE</bdi> في العامل
              </dt>
              <dd className="font-medium text-[#182E2A]">
                {status.worker.restoreMode ? 'مفعّل' : 'غير مفعّل'}
              </dd>
            </div>
            {status.worker.lastErrorCode && (
              <div
                data-testid="ops-worker-error-box"
                className="p-3 rounded-[9px] border border-[#F2D09B] bg-[#FFF4E5] text-[#805C24] space-y-1.5 min-w-0"
              >
                <dt className="text-xs font-bold flex flex-wrap items-center gap-2">
                  <span>آخر رمز خطأ</span>
                  <bdi
                    dir="ltr"
                    data-testid="ops-worker-error-code"
                    className="font-mono px-1.5 py-0.5 rounded bg-white/80 border border-[#F2D09B] break-all"
                  >
                    {status.worker.lastErrorCode}
                  </bdi>
                </dt>
                <dd className="text-xs leading-relaxed break-words">
                  {workerErrorDetails(status.worker.lastErrorCode)}
                </dd>
                {status.worker.lastErrorAt && (
                  <dd className="text-xs break-words">
                    <span className="font-medium">وقت الخطأ: </span>
                    {formatInstantPair(status.worker.lastErrorAt)}
                  </dd>
                )}
              </div>
            )}
          </dl>
        </section>

        {/* 4. النسخ الاحتياطي (عقد T19 للقراءة فقط) */}
        <section
          aria-labelledby="ops-backup-heading"
          data-testid="ops-backup-section"
          className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-4 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF]">
            <h2 id="ops-backup-heading" className="text-base font-bold text-[#182E2A]">
              النسخ الاحتياطي (قراءة فقط)
            </h2>
            <StatusBadge tone={backup.tone} label={backup.label} testId="ops-backup-badge" />
          </div>

          <p className="text-xs text-[#586B65] break-words">{backup.detail}</p>

          <dl className="space-y-3 text-sm min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-[#586B65]">حالة المحاولة الأخيرة</dt>
              <dd className="font-medium text-[#182E2A]">
                {status.backup.lastAttemptStatus === 'SUCCESS' && 'ناجحة (SUCCESS)'}
                {status.backup.lastAttemptStatus === 'FAILED' && 'فاشلة (FAILED)'}
                {status.backup.lastAttemptStatus === null && 'غير متوفرة'}
              </dd>
            </div>
            <div className="space-y-1 min-w-0">
              <dt className="text-xs text-[#586B65]">وقت آخر محاولة</dt>
              <dd className="break-words">{formatInstantPair(status.backup.lastAttemptAt)}</dd>
            </div>
            <div className="space-y-1 min-w-0">
              <dt className="text-xs text-[#586B65]">آخر نسخة احتياطية سليمة</dt>
              <dd className="break-words">{formatInstantPair(status.backup.lastHealthyBackupAt)}</dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-[#586B65]">عمر آخر نسخة سليمة (الحد: 24 ساعة)</dt>
              <dd className="font-medium text-[#182E2A]">
                {status.backup.ageHours !== null ? (
                  <span>
                    <bdi dir="ltr" className="font-mono text-xs">
                      {status.backup.ageHours}h
                    </bdi>{' '}
                    / <bdi dir="ltr" className="font-mono text-xs">24h</bdi>
                  </span>
                ) : (
                  <span className="text-[#586B65]">غير متوفر</span>
                )}
              </dd>
            </div>
            {(status.backup.backupId || status.backup.repository || status.backup.errorCode) && (
              <div className="pt-2 border-t border-[#E1E5DF] flex flex-wrap gap-x-4 gap-y-1 text-xs text-[#586B65]">
                {status.backup.repository && (
                  <span>
                    المستودع: <bdi dir="ltr" className="font-mono text-[#182E2A]">{status.backup.repository}</bdi>
                  </span>
                )}
                {status.backup.backupId && (
                  <span>
                    المعرف: <bdi dir="ltr" className="font-mono text-[#182E2A] break-all">{status.backup.backupId}</bdi>
                  </span>
                )}
                {status.backup.errorCode && (
                  <span className="text-[#A4262C] break-all min-w-0">
                    رمز الخطأ: <bdi dir="ltr" className="font-mono break-all">{status.backup.errorCode}</bdi>
                  </span>
                )}
              </div>
            )}
          </dl>
        </section>

        {/* 5. سعة التخزين والقرص */}
        <section
          aria-labelledby="ops-disk-heading"
          data-testid="ops-disk-section"
          className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-4 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF]">
            <h2 id="ops-disk-heading" className="text-base font-bold text-[#182E2A]">
              سعة التخزين والقرص
            </h2>
            <StatusBadge tone={disk.tone} label={disk.label} testId="ops-disk-badge" />
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-[#586B65]">
            <span>
              عتبة التحذير:{' '}
              <bdi dir="ltr" className="font-mono font-bold text-[#805C24]">
                {status.disk.warnPercent}%
              </bdi>
            </span>
            <span aria-hidden="true">•</span>
            <span>
              عتبة الاستعجال:{' '}
              <bdi dir="ltr" className="font-mono font-bold text-[#A4262C]">
                {status.disk.urgentPercent}%
              </bdi>
            </span>
          </div>

          {status.disk.volumes.length === 0 ? (
            <p className="text-sm text-[#586B65]">حالة سعة التخزين غير معروفة.</p>
          ) : (
            <ul className="space-y-3 min-w-0">
              {status.disk.volumes.map((vol) => {
                const volBadge = diskBadge(vol.status);
                return (
                  <li
                    key={vol.label}
                    className="p-3 rounded-[9px] border border-[#E1E5DF] bg-[#F7F8F5] space-y-1.5 min-w-0"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-sm font-bold text-[#182E2A]">
                          {formatVolumeName(vol.label)}
                        </span>{' '}
                        <bdi dir="ltr" className="text-xs font-mono text-[#586B65]">
                          ({vol.label})
                        </bdi>
                      </div>
                      <StatusBadge tone={volBadge.tone} label={volBadge.label} />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#586B65]">
                      <span>
                        نسبة الاستخدام:{' '}
                        {vol.usedPercent !== null ? (
                          <bdi dir="ltr" className="font-mono font-bold text-[#182E2A]">
                            {vol.usedPercent}%
                          </bdi>
                        ) : (
                          'غير معروف'
                        )}
                      </span>
                      {vol.totalBytes !== null && (
                        <bdi dir="ltr" className="font-mono">
                          {formatBytes(vol.usedBytes)} / {formatBytes(vol.totalBytes)} (متاح:{' '}
                          {formatBytes(vol.availableBytes)})
                        </bdi>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="p-3 rounded-[9px] border border-[#E1E5DF] bg-[#F7F8F5] text-xs text-[#182E2A] leading-relaxed">
            <strong>تنبيه:</strong> لا يقوم النظام بأي حذف تلقائي للمستندات أو الملفات عند امتلاء القرص؛ يتطلب ارتفاع الاستخدام تدخلاً يدوياً من مسؤول التشغيل.
          </div>
        </section>
      </div>

      {/* 6. سجل آخر نسخة احتياطية موثقة وآخر تجربة استعادة (T19) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 min-w-0">
        <section
          aria-labelledby="ops-verified-backup-heading"
          data-testid="ops-verified-backup-section"
          className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-4 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF]">
            <h2 id="ops-verified-backup-heading" className="text-base font-bold text-[#182E2A]">
              آخر نسخة احتياطية موثقة
            </h2>
            <StatusBadge
              tone={lastVerifiedBackup ? 'healthy' : 'unknown'}
              label={lastVerifiedBackup ? 'موثقة' : 'لا توجد نسخة موثقة'}
              testId="ops-verified-backup-badge"
            />
          </div>

          {!lastVerifiedBackup ? (
            <p className="text-sm text-[#586B65]">
              لم يتم تسجيل نسخة احتياطية موثقة في قاعدة البيانات بعد.
            </p>
          ) : (
            <dl className="space-y-3 text-sm min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="text-[#586B65]">معرف النسخة</dt>
                <dd className="text-[#182E2A]">
                  <bdi dir="ltr" className="font-mono text-xs break-all" data-testid="ops-verified-backup-id">
                    {lastVerifiedBackup.backupId}
                  </bdi>
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="text-[#586B65]">الوجهة / القراءة الكاملة</dt>
                <dd className="text-[#182E2A] flex flex-wrap items-center gap-2">
                  <bdi dir="ltr" className="font-mono text-xs font-bold">
                    {lastVerifiedBackup.repositoryTarget}
                  </bdi>
                  <span aria-hidden="true" className="text-[#E1E5DF]">•</span>
                  <span className="text-xs">
                    {lastVerifiedBackup.verifiedReadData ? 'تم التحقق بقراءة البيانات' : 'تحقق بنية فقط'}
                  </span>
                </dd>
              </div>
              <div className="space-y-1 min-w-0">
                <dt className="text-xs text-[#586B65]">وقت التوثيق</dt>
                <dd className="break-words">{formatInstantPair(lastVerifiedBackup.verifiedAt)}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="text-[#586B65]">الملفات الموثقة / المفاتيح المطلوبة</dt>
                <dd className="text-[#182E2A]">
                  <bdi dir="ltr" className="font-mono text-xs">
                    {lastVerifiedBackup.pinnedFileCount} / {lastVerifiedBackup.documentVersionCount}
                  </bdi>{' '}
                  • مفاتيح:{' '}
                  <bdi dir="ltr" className="font-mono text-xs">
                    {lastVerifiedBackup.requiredKeyIdCount}
                  </bdi>
                </dd>
              </div>
              {lastVerifiedBackup.measuredDowntimeMs !== null && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <dt className="text-[#586B65]">مدة إغلاق الكتابة المقيسة</dt>
                  <dd className="text-[#182E2A]">
                    <bdi dir="ltr" className="font-mono text-xs">
                      {lastVerifiedBackup.measuredDowntimeMs} ms
                    </bdi>
                  </dd>
                </div>
              )}
            </dl>
          )}
        </section>

        <section
          aria-labelledby="ops-restore-drill-heading"
          data-testid="ops-restore-drill-section"
          className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-4 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF] min-w-0">
            <div className="min-w-0 space-y-0.5">
              <h2 id="ops-restore-drill-heading" className="text-base font-bold text-[#182E2A]">
                آخر تجربة استعادة موثقة
              </h2>
              <p className="text-xs text-[#586B65]">
                حالة سلامة التحقق منفصلة عن تحقيق أهداف <bdi dir="ltr">RPO/RTO</bdi>
              </p>
            </div>
            {lastRestoreDrill ? (
              (() => {
                const badge = drillStatusBadge(lastRestoreDrill.status);
                return (
                  <StatusBadge
                    tone={badge.tone}
                    label={badge.label}
                    code={badge.code}
                    testId="ops-restore-drill-badge"
                  />
                );
              })()
            ) : (
              <StatusBadge
                tone="unknown"
                label="لم تُسجّل تجربة بعد"
                testId="ops-restore-drill-badge"
              />
            )}
          </div>

          {!lastRestoreDrill ? (
            <p className="text-sm text-[#586B65]">
              لم يتم تسجيل تجربة استعادة كاملة في بيئة معزولة بعد.
            </p>
          ) : (
            (() => {
              const rpoBadge = targetAttainmentBadge(lastRestoreDrill.rpoTargetMet);
              const rtoBadge = targetAttainmentBadge(lastRestoreDrill.rtoTargetMet);
              const drillTimestampIso =
                lastRestoreDrill.verifiedAt ??
                lastRestoreDrill.recoveryCompletedAt ??
                lastRestoreDrill.restoreStartedAt;
              const drillTimestampLabel = lastRestoreDrill.verifiedAt
                ? 'وقت التحقق'
                : lastRestoreDrill.recoveryCompletedAt
                  ? 'وقت إتمام الاستعادة'
                  : 'وقت بدء الاستعادة';
              const drillChecks = [
                {
                  key: 'oldSessionsRevoked',
                  label: 'إلغاء الجلسات القديمة',
                  verified: lastRestoreDrill.oldSessionsRevoked,
                  testId: 'ops-restore-drill-check-sessions-revoked',
                },
                {
                  key: 'jobsBlockedVerified',
                  label: (
                    <>
                      منع المهام في <bdi dir="ltr">RESTORE_MODE</bdi>
                    </>
                  ),
                  verified: lastRestoreDrill.jobsBlockedVerified,
                  testId: 'ops-restore-drill-check-jobs-blocked',
                },
                {
                  key: 'appLoginVerified',
                  label: (
                    <>
                      دخول المالك بـ <bdi dir="ltr">TOTP</bdi>
                    </>
                  ),
                  verified: lastRestoreDrill.appLoginVerified,
                  testId: 'ops-restore-drill-check-app-login',
                },
                {
                  key: 'recoveryCodeVerified',
                  label: 'رمز الاسترداد',
                  verified: lastRestoreDrill.recoveryCodeVerified,
                  testId: 'ops-restore-drill-check-recovery-code',
                },
                {
                  key: 'oldSessionRejectedVerified',
                  label: 'رفض الجلسة السابقة',
                  verified: lastRestoreDrill.oldSessionRejectedVerified,
                  testId: 'ops-restore-drill-check-old-session-rejected',
                },
                {
                  key: 'pdfAndFinanceVerified',
                  label: (
                    <>
                      فحص ملف <bdi dir="ltr">PDF</bdi> وكشف الحساب
                    </>
                  ),
                  verified: lastRestoreDrill.pdfAndFinanceVerified,
                  testId: 'ops-restore-drill-check-pdf-finance',
                },
              ];

              return (
                <div className="space-y-3 min-w-0">
                  {(lastRestoreDrill.rpoTargetMet === false ||
                    lastRestoreDrill.rtoTargetMet === false) && (
                    <div
                      role="status"
                      data-testid="ops-restore-drill-target-missed"
                      className="flex items-start gap-2 rounded-[9px] border border-[#F2D09B] bg-[#FFF4E5] px-3 py-2 text-xs text-[#805C24] min-w-0 break-words"
                    >
                      <IconWarning className="w-4 h-4 shrink-0 mt-0.5" />
                      <span className="min-w-0 break-words">
                        تنبيه أهداف التشغيل: تجاوزت هذه التجربة هدف{' '}
                        <bdi dir="ltr" className="font-mono font-bold">
                          {lastRestoreDrill.rpoTargetMet === false &&
                          lastRestoreDrill.rtoTargetMet === false
                            ? 'RPO / RTO'
                            : lastRestoreDrill.rpoTargetMet === false
                              ? 'RPO'
                              : 'RTO'}
                        </bdi>{' '}
                        المستهدف، بشكل منفصل عن نتيجة سلامة الاستعادة.
                      </span>
                    </div>
                  )}

                  <dl className="space-y-3 text-sm min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                      <dt className="text-[#586B65] min-w-0 break-words">معرف التجربة</dt>
                      <dd className="text-[#182E2A] text-xs min-w-0">
                        <bdi dir="ltr" className="font-mono break-all" data-testid="ops-restore-drill-id">
                          {lastRestoreDrill.drillId}
                        </bdi>
                      </dd>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                      <dt className="text-[#586B65] min-w-0 break-words">معرف النسخة المختبرة</dt>
                      <dd className="text-[#182E2A] text-xs min-w-0">
                        <bdi dir="ltr" className="font-mono break-all" data-testid="ops-restore-drill-backup-id">
                          {lastRestoreDrill.backupId}
                        </bdi>
                      </dd>
                    </div>
                    <div className="space-y-1 min-w-0">
                      <dt className="text-xs text-[#586B65]">{drillTimestampLabel}</dt>
                      <dd className="break-words min-w-0">{formatInstantPair(drillTimestampIso)}</dd>
                    </div>
                    {lastRestoreDrill.reportedAt && (
                      <div className="space-y-1 min-w-0">
                        <dt className="text-xs text-[#586B65]">وقت تسجيل التقرير</dt>
                        <dd className="break-words min-w-0" data-testid="ops-restore-drill-reported-at">
                          {formatInstantPair(lastRestoreDrill.reportedAt)}
                        </dd>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                      <dt className="text-[#586B65] min-w-0 break-words">
                        فجوة البيانات (هدف <bdi dir="ltr">RPO</bdi> ≤{' '}
                        {formatTargetThresholdArabic(lastRestoreDrill.rpoTargetSeconds)})
                      </dt>
                      <dd
                        className="text-[#182E2A] font-medium flex flex-wrap items-center gap-2 min-w-0"
                        data-testid="ops-restore-drill-rpo"
                      >
                        <span className="break-words">
                          {formatDurationSeconds(lastRestoreDrill.rpoGapSeconds)}
                        </span>
                        <StatusBadge
                          tone={rpoBadge.tone}
                          label={rpoBadge.label}
                          testId="ops-restore-drill-rpo-target"
                        />
                      </dd>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                      <dt className="text-[#586B65] min-w-0 break-words">
                        مدة الاستعادة منذ جاهزية الخادم البديل (هدف <bdi dir="ltr">RTO</bdi> ≤{' '}
                        {formatTargetThresholdArabic(lastRestoreDrill.rtoTargetSeconds)})
                      </dt>
                      <dd
                        className="text-[#182E2A] font-medium flex flex-wrap items-center gap-2 min-w-0"
                        data-testid="ops-restore-drill-rto"
                      >
                        <span className="break-words">
                          {formatDurationSeconds(lastRestoreDrill.rtoDurationSeconds)}
                        </span>
                        <StatusBadge
                          tone={rtoBadge.tone}
                          label={rtoBadge.label}
                          testId="ops-restore-drill-rto-target"
                        />
                      </dd>
                    </div>
                    {lastRestoreDrill.scriptDurationSeconds !== null && (
                      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                        <dt className="text-[#586B65] min-w-0 break-words">
                          مدة تنفيذ نص الاستعادة
                        </dt>
                        <dd
                          className="text-[#182E2A] font-medium break-words min-w-0"
                          data-testid="ops-restore-drill-script-duration"
                        >
                          {formatDurationSeconds(lastRestoreDrill.scriptDurationSeconds)}
                        </dd>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                      <dt className="text-[#586B65] min-w-0 break-words">
                        تطابق الملفات / فك تشفير الهويات
                      </dt>
                      <dd className="text-[#182E2A] min-w-0 break-words">
                        <bdi dir="ltr" className="font-mono text-xs">
                          {lastRestoreDrill.verifiedFileCount} / {lastRestoreDrill.manifestFileCount}
                        </bdi>{' '}
                        • هويات:{' '}
                        <bdi dir="ltr" className="font-mono text-xs">
                          {lastRestoreDrill.identitiesVerifiedCount}
                        </bdi>
                      </dd>
                    </div>
                    <div className="space-y-1.5 min-w-0">
                      <dt className="text-xs text-[#586B65]">ملخص فحوصات التحقق</dt>
                      <dd className="min-w-0">
                        <ul
                          data-testid="ops-restore-drill-checks"
                          className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 min-w-0"
                        >
                          {drillChecks.map((check) => (
                            <li
                              key={check.key}
                              data-testid={check.testId}
                              className="flex items-start gap-1.5 rounded-[7px] border border-[#E1E5DF] bg-[#F7F8F5] px-2.5 py-1.5 text-xs min-w-0 break-words"
                            >
                              {check.verified ? (
                                <IconCheck className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#206452]" />
                              ) : (
                                <IconClock className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#586B65]" />
                              )}
                              <span className="min-w-0 break-words">
                                <span className="text-[#182E2A] font-medium">{check.label}:</span>{' '}
                                <span
                                  className={
                                    check.verified ? 'text-[#206452] font-bold' : 'text-[#586B65]'
                                  }
                                >
                                  {check.verified ? 'تم التحقق' : 'لم يُتحقق'}
                                </span>
                              </span>
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </div>
                    {lastRestoreDrill.errorCode && (
                      <div className="text-xs text-[#A4262C] rounded-[9px] border border-red-200 bg-red-50/70 p-2.5 min-w-0 break-words">
                        <span className="font-bold">رمز الخطأ:</span>{' '}
                        <bdi
                          dir="ltr"
                          data-testid="ops-restore-drill-error-code"
                          className="font-mono break-all min-w-0"
                        >
                          {lastRestoreDrill.errorCode}
                        </bdi>
                      </div>
                    )}
                    <p className="text-xs text-[#586B65] pt-1 border-t border-[#E1E5DF] break-words">
                      ملاحظة: قيم <bdi dir="ltr">RPO/RTO</bdi> أهداف تشغيلية وليست ضمانات قبل القياس الفعلي على حجم الأرشيف الكامل.
                    </p>
                  </dl>
                </div>
              );
            })()
          )}
        </section>
      </div>

      {/* 7. سياسة فحص المستندات (ADR 0003) */}
      <section
        aria-labelledby="ops-scan-policy-heading"
        data-testid="ops-scan-policy-section"
        className="bg-white rounded-[9px] border border-[#E1E5DF] p-4 sm:p-6 shadow-xs space-y-3 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E1E5DF]">
          <h2 id="ops-scan-policy-heading" className="text-base font-bold text-[#182E2A]">
            سياسة فحص المستندات (<bdi dir="ltr">ADR 0003</bdi>)
          </h2>
          <StatusBadge tone="unknown" label="لم يُفحص ضد الفيروسات" testId="ops-scan-badge" />
        </div>
        <p className="text-sm text-[#182E2A] leading-relaxed break-words">
          الوضع الحالي:{' '}
          <bdi dir="ltr" className="font-mono text-xs font-bold px-1.5 py-0.5 rounded bg-[#F7F8F5] border border-[#E1E5DF]">
            {status.scanPolicy.policyCode ?? 'NOT_SCANNED_POLICY'}
          </bdi>{' '}
          — المستندات المرفوعة تحمل وسم «لم يُفحص ضد الفيروسات»، مع تعطيل محرك{' '}
          <bdi dir="ltr" className="font-mono text-xs">
            ClamAV
          </bdi>{' '}
          في الإصدار الأولي حسب قرار البنية المعتمد.
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#586B65]">
          <span>
            وضع السياسة: <bdi dir="ltr" className="font-mono">{status.scanPolicy.mode}</bdi>
          </span>
          {status.scanPolicy.policyVersion && (
            <span>
              الإصدار: <bdi dir="ltr" className="font-mono">{status.scanPolicy.policyVersion}</bdi>
            </span>
          )}
        </div>
      </section>

      {/* 7. إشعار إجراءات التشغيل */}
      <section
        aria-label="إشعار إجراءات التشغيل"
        data-testid="ops-manual-runbook-notice"
        className="rounded-[9px] border border-[#206452/20] bg-[#E8F2ED] p-4 text-sm text-[#182E2A] leading-relaxed"
      >
        <strong>ملاحظة تشغيلية:</strong> تُنفذ عمليات النسخ الاحتياطي واستعادة الخادم عبر إجراءات التشغيل المعتمدة على مستوى البنية التحتية فقط، وليست من الواجهة اليومية للنظام.
      </section>
    </div>
  );
}