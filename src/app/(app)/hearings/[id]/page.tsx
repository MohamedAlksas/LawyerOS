import React from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { authorize } from '@/modules/identity/authorize';
import { getHearingPageData } from '@/modules/scheduling/hearing-service';
import {
  HEARING_STATUS_LABELS,
  HEARING_STATUS_CLASSES,
  formatHearingDateDisplay,
  isHearingDateInFutureCairo,
} from '@/components/hearings/hearing-ui-types';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { hasCompleteProceedingRegistration } from '@/modules/matters/matter-types';
import { mapLinkableDocumentSummary } from '@/modules/scheduling/hearing-types';
import {
  DOCUMENT_TYPE_LABELS_AR,
  type LinkableDocumentRow,
} from '@/modules/documents/document-types';
import {
  getLinkableDocumentScanBadgeClass,
  shouldShowEverydayScanAlert,
} from '@/components/documents/document-ui-helpers';
import { formatCairoDateOnly } from '@/components/matters/matter-ui-types';

const UUID_REGEX = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

interface HearingDetailPageProps {
  searchParams?: Promise<{ from?: string | string[] }>;
  params: Promise<{
    id: string;
  }>;
}

export const metadata = { title: 'تفاصيل الجلسة' };

export default async function HearingDetailPage({ params, searchParams }: HearingDetailPageProps) {
  const { id } = await params;

  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, UUID_REGEX.test(id) ? `/hearings/${id}` : undefined);
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض تفاصيل هذه الجلسة.</p>
        </div>
      );
    }
    throw error;
  }

  if (!UUID_REGEX.test(id)) {
    notFound();
  }

  const pageData = await getHearingPageData(actor, id);
  if (!pageData) {
    notFound();
  }
  const { hearing, canReadDocuments } = pageData;

  const proceeding = hearing.proceeding;
  const matter = proceeding.matter;
  const isProceedingComplete = hasCompleteProceedingRegistration(proceeding);
  const docketText = proceeding.numberText && proceeding.yearLabel
    ? `${proceeding.numberText}/${proceeding.yearLabel}`
    : null;
  const canWriteClientData = authorize(actor, 'WRITE_CLIENT_DATA');
  const isArchived = Boolean(proceeding.archivedAt || matter.archivedAt || matter.status === 'ARCHIVED');
  const cairoToday = getCairoTodayDateString();
  const dateIso = hearing.hearingDate.toISOString().slice(0, 10);
  const formattedDate = formatCairoDateOnly(hearing.hearingDate.toISOString());
  const isFutureScheduled =
    hearing.status === 'SCHEDULED' && isHearingDateInFutureCairo(dateIso, cairoToday);
  const canOpenResult =
    canWriteClientData &&
    !isArchived &&
    (hearing.status === 'SCHEDULED' || hearing.status === 'COMPLETED');
  const latestResult = hearing.results[0] || null;
  const rawDecisionDoc =
    canReadDocuments && latestResult && 'decisionDocument' in latestResult
      ? (latestResult.decisionDocument as LinkableDocumentRow | null | undefined)
      : null;
  const latestDecisionDoc = canReadDocuments ? mapLinkableDocumentSummary(rawDecisionDoc) : null;

  return (
    <div className="max-w-4xl mx-auto space-y-6 pb-12" dir="rtl" lang="ar-EG">
      {/* Navigation Breadcrumb */}
      <nav aria-label="مسار التنقل" className="text-xs text-[#586B65] flex items-center gap-1.5 flex-wrap">
        <Link href="/matters" className="hover:text-[#15594B] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded">
          القضايا
        </Link>
        <span aria-hidden="true">/</span>
        <Link href={`/matters/${matter.id}`} className="hover:text-[#15594B] hover:underline font-mono focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded">
          <bdi dir="ltr">{matter.fileCode}</bdi>
        </Link>
        <span aria-hidden="true">/</span>
        <Link
          href={`/matters/${matter.id}/proceedings/${proceeding.id}`}
          className="hover:text-[#15594B] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] rounded"
        >
          {isProceedingComplete ? (
            <>
              قيد قضائي <bdi dir="ltr">{docketText}</bdi>
            </>
          ) : (
            'قيد قضائي (مسودة)'
          )}
        </Link>
        <span aria-hidden="true">/</span>
        <span className="text-[#182E2A] font-semibold">تفاصيل الجلسة</span>
      </nav>
      {(await searchParams)?.from === 'history' && (
        <Link
          href={`/matters/${matter.id}?tab=hearings`}
          className="inline-flex min-h-[44px] items-center rounded-lg px-3 font-semibold text-[#15594B] hover:underline focus-visible:ring-2"
        >
          الرجوع إلى جلسات القضية
        </Link>
      )}

      {/* Main Header Card */}
      <div className="bg-white rounded-[8px] border border-[#E1E5DF] p-6 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E8F2ED] pb-4">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold text-[#182E2A] [overflow-wrap:anywhere]">
                تفاصيل موعد الجلسة
              </h1>
              <span className={`px-2.5 py-0.5 rounded-[9px] text-xs font-semibold ${HEARING_STATUS_CLASSES[hearing.status]}`}>
                {HEARING_STATUS_LABELS[hearing.status]}
              </span>
            </div>
            <p className="text-xs text-[#586B65]">
              تاريخ الجلسة: <bdi dir="ltr" className="font-semibold text-[#182E2A]">{dateIso}</bdi> ({formattedDate})
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 max-w-full">
            {canOpenResult ? (
              isFutureScheduled ? (
                <span
                  data-testid="future-hearing-result-notice"
                  className="px-3 py-2 rounded-[9px] border border-[var(--diwan-pending)]/40 bg-[var(--diwan-pending-bg)] text-[var(--diwan-pending)] text-xs font-semibold leading-relaxed [overflow-wrap:anywhere]"
                >
                  تسجيل نتيجة الجلسة يبدأ يوم انعقادها ({formatHearingDateDisplay(dateIso)})
                </span>
              ) : (
                <Link
                  href={`/hearings/${hearing.id}/result`}
                  data-testid="hearing-result-link"
                  className="px-4 py-2 bg-[#15594B] hover:bg-[#0E4338] text-white text-xs font-bold rounded-[9px] transition-colors min-h-[44px] flex items-center gap-1.5 shadow-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B] focus-visible:ring-offset-2"
                >
                  <span>{hearing.status === 'COMPLETED' ? 'عرض النتيجة / تصحيح' : 'تسجيل قرار ونتيجة الجلسة'}</span>
                </Link>
              )
            ) : isArchived ? (
              <span
                data-testid="hearing-readonly-badge"
                className="px-3 py-1.5 bg-stone-100 text-stone-700 border border-stone-300 rounded-[9px] text-xs font-semibold"
              >
                أرشيف (للقراءة فقط)
              </span>
            ) : null}
          </div>
        </div>

        {/* Proceeding Status Indicator (Incomplete vs Registered) */}
        {!isProceedingComplete && (
          <div
            role="alert"
            data-testid="incomplete-proceeding-badge"
            className="p-3 bg-amber-50 border border-amber-300 rounded-[9px] text-xs text-amber-900 flex items-center gap-2"
          >
            <div className="space-y-0.5">
              <span className="font-bold">الرقم غير مستكمل</span>:
              <span className="text-[#586B65] me-1">
                هذه الجلسة مقيدة ضمن قيد قضائي مسودة لم يستكمل رقم القضية بالمحكمة بعد. الموعد ساري ومنظم.
              </span>
            </div>
          </div>
        )}

        {/* Hearing Metadata Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 text-xs pt-2">
          <div className="space-y-1 p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E8F2ED]">
            <span className="text-[#586B65] block font-medium">ساعة الانعقاد:</span>
            <div className="font-bold text-[#182E2A]">
              {hearing.hearingTime ? (
                <bdi dir="ltr" className="font-mono text-sm">{hearing.hearingTime}</bdi>
              ) : (
                <span data-testid={`hearing-time-${hearing.id}`} className="text-[#586B65] italic">
                  الساعة غير محددة
                </span>
              )}
            </div>
          </div>

          <div className="space-y-1 p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E8F2ED] min-w-0">
            <span className="text-[#586B65] block font-medium">المحكمة والدائرة:</span>
            <div className="font-bold text-[#182E2A] [overflow-wrap:anywhere]">
              {proceeding.court.name} {proceeding.circuit ? `— ${proceeding.circuit}` : ''}
            </div>
          </div>

          <div className="space-y-1 p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E8F2ED] min-w-0">
            <span className="text-[#586B65] block font-medium">القيد والقضية:</span>
            <div className="font-bold text-[#182E2A] [overflow-wrap:anywhere]">
              {isProceedingComplete ? (
                <span>
                  رقم <bdi dir="ltr">{docketText}</bdi>
                </span>
              ) : (
                <span className="text-amber-700">مسودة بدون رقم رسمي</span>
              )}
            </div>
          </div>

          {hearing.courtHall && (
            <div className="space-y-1 p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E8F2ED] min-w-0">
              <span className="text-[#586B65] block font-medium">القاعة / الدور:</span>
              <div className="font-bold text-[#182E2A] [overflow-wrap:anywhere]">{hearing.courtHall}</div>
            </div>
          )}

          {hearing.rollNumber && (
            <div className="space-y-1 p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E8F2ED] min-w-0">
              <span className="text-[#586B65] block font-medium">رقم الرول:</span>
              <div className="font-bold text-[#182E2A] font-mono [overflow-wrap:anywhere]">
                <bdi dir="ltr">{hearing.rollNumber}</bdi>
              </div>
            </div>
          )}

          {hearing.purpose && (
            <div className="space-y-1 p-3 bg-[#F7F8F5] rounded-[9px] border border-[#E8F2ED] sm:col-span-2 min-w-0">
              <span className="text-[#586B65] block font-medium">الغرض المطلوب:</span>
              <div className="font-semibold text-[#182E2A] [overflow-wrap:anywhere]">{hearing.purpose}</div>
            </div>
          )}
        </div>

        {hearing.status === 'RESCHEDULED' && hearing.rescheduleReason && (
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-[9px] text-xs text-amber-900 [overflow-wrap:anywhere]">
            <span className="font-bold">سبب تعديل الموعد: </span>
            <span>{hearing.rescheduleReason}</span>
          </div>
        )}

        {hearing.status === 'CANCELLED' && hearing.cancellationReason && (
          <div className="p-3 bg-stone-100 border border-stone-300 rounded-[9px] text-xs text-stone-800 [overflow-wrap:anywhere]">
            <span className="font-bold">سبب الإلغاء: </span>
            <span>{hearing.cancellationReason}</span>
          </div>
        )}
      </div>

      {/* Recorded Result & Revision History (if completed) */}
      {latestResult && (
        <div className="bg-white rounded-[8px] border border-[#E1E5DF] p-6 shadow-xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E8F2ED] pb-3">
            <h2 className="text-base font-bold text-[#182E2A] flex items-center gap-2">
              <span>قرار المحكمة المسجل</span>
            </h2>
            <span className="text-xs text-[#586B65]">
              {latestResult.revision > 1
                ? `مصححة (مراجعة ${latestResult.revision}) • `
                : ''}
              سُجلت بتاريخ {formatCairoDateOnly(latestResult.recordedAt.toISOString())}
            </span>
          </div>

          <div className="p-4 bg-teal-50/60 border border-teal-200 rounded-[9px] space-y-2">
            <span className="text-xs text-[#15594B] font-bold block">منطوق القرار:</span>
            <p className="text-sm font-bold text-[#182E2A] whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
              {latestResult.decisionText}
            </p>
          </div>

          {latestResult.decisionDocumentId && canReadDocuments && (
            <div className="p-3 bg-[#F7F8F5] border border-[#E1E5DF] rounded-[9px] text-xs flex flex-wrap items-center gap-2">
              <span className="font-bold text-[#586B65]">مستند القرار المرتبط:</span>
              <Link
                href={`/documents/${latestResult.decisionDocumentId}`}
                data-testid="hearing-decision-document-link"
                className="inline-flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-[9px] bg-white border border-[#E1E5DF] text-[#15594B] hover:bg-[#E8F2ED] font-semibold min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#15594B]"
              >
                <bdi className="[overflow-wrap:anywhere]">
                  {latestDecisionDoc?.title ?? 'عرض مستند القرار'}
                </bdi>
                {latestDecisionDoc && (
                  <span className="text-[11px] text-[#586B65]">
                    ({DOCUMENT_TYPE_LABELS_AR[latestDecisionDoc.documentType]})
                  </span>
                )}
                {latestDecisionDoc?.scanStatusLabel &&
                  shouldShowEverydayScanAlert(latestDecisionDoc.scanStatus) && (
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-[9px] text-[11px] font-semibold border ${getLinkableDocumentScanBadgeClass(latestDecisionDoc)}`}
                    >
                      {latestDecisionDoc.scanStatusLabel}
                    </span>
                  )}
              </Link>
            </div>
          )}

          {latestResult.correctionReason && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-[9px] text-xs text-amber-900 space-y-1 [overflow-wrap:anywhere]">
              <span className="font-bold block">سبب التصحيح:</span>
              <p>{latestResult.correctionReason}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
