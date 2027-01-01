import React from 'react';
import { notFound, redirect } from 'next/navigation';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { getHearingPageData, listHearingsForProceeding } from '@/modules/scheduling/hearing-service';
import type { DuplicateHearingCandidate } from '@/components/hearings/hearing-ui-types';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { listDocuments } from '@/modules/documents/document-service';
import type { LinkableDocumentRow } from '@/modules/documents/document-types';
import { mapLinkableDocumentSummary, type LinkableDocumentSummary } from '@/modules/scheduling/hearing-types';
import { readParam } from '@/lib/search-params';
import { sanitizeReturnTo } from '@/lib/sanitize-return-to';
import { HearingResultClient } from './hearing-result-client';

const UUID_REGEX = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

interface HearingResultPageProps {
  params: Promise<{
    id: string;
  }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export const metadata = { title: 'تسجيل نتيجة الجلسة' };

export default async function HearingResultPage({ params, searchParams }: HearingResultPageProps) {
  const { id } = await params;
  const resolvedSearchParams = searchParams ? await searchParams : {};
  const safeReturnTo = sanitizeReturnTo(readParam(resolvedSearchParams, 'returnTo'), `/hearings/${id}`);

  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'WRITE_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, UUID_REGEX.test(id) ? `/hearings/${id}/result` : undefined);
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded border border-red-200 text-[#A4262C]" dir="rtl">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لتسجيل نتيجة هذه الجلسة.</p>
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
  const { hearing, canReadDocuments, nextHearing } = pageData;
  if (hearing.proceeding.archivedAt || hearing.proceeding.matter.archivedAt || hearing.proceeding.matter.status === 'ARCHIVED') {
    redirect(`/hearings/${id}`);
  }

  const latestResult = hearing.results[0] || null;
  const rawDecisionDoc =
    canReadDocuments && latestResult && 'decisionDocument' in latestResult
      ? (latestResult.decisionDocument as LinkableDocumentRow | null | undefined)
      : null;
  const dateIso = hearing.hearingDate.toISOString().slice(0, 10);
  const serverCairoToday = getCairoTodayDateString();

  let otherScheduledHearings: DuplicateHearingCandidate[] = [];
  try {
    const proceedingHearings = await listHearingsForProceeding(actor, hearing.proceedingId);
    otherScheduledHearings = proceedingHearings
      .filter((h) => h.id !== hearing.id && h.status === 'SCHEDULED')
      .map((h) => ({
        id: h.id,
        proceedingId: h.proceedingId,
        hearingDate: h.hearingDate,
        hearingTime: h.hearingTime ?? null,
        status: h.status,
      }));
  } catch {
    otherScheduledHearings = [];
  }
  const nextDateIso = nextHearing ? nextHearing.hearingDate.toISOString().slice(0, 10) : null;
  const nextHearingDuplicateDateWarning =
    nextHearing && nextHearing.status === 'SCHEDULED' && nextDateIso
      ? otherScheduledHearings.some((h) => h.id !== nextHearing.id && h.hearingDate === nextDateIso)
      : false;

  let availableDocuments: LinkableDocumentSummary[] = [];
  let documentsLoadError: string | undefined;
  let documentsOverflow = false;
  let totalMatterDocuments = 0;
  if (canReadDocuments) {
    try {
      const docsRes = await listDocuments(actor, {
        matterId: hearing.proceeding.matterId,
        limit: 100,
      });
      documentsOverflow = docsRes.total > docsRes.documents.length;
      totalMatterDocuments = docsRes.total;
      availableDocuments = docsRes.documents
        .filter(
          (d) =>
            !d.archivedAt &&
            d.currentVersionId &&
            d.currentVersion?.isReady &&
            (!d.proceedingId || d.proceedingId === hearing.proceedingId) &&
            (!d.hearingId || d.hearingId === hearing.id)
        )
        .map((d) => ({
          id: d.id,
          title: d.title,
          documentType: d.documentType,
          currentVersionId: d.currentVersionId,
          scanStatus: d.currentVersion!.scanStatus,
          scanStatusLabel: d.currentVersion!.scanStatusLabel,
          proceedingId: d.proceedingId,
          hearingId: d.hearingId,
        }));
    } catch {
      availableDocuments = [];
      documentsLoadError = 'تعذر تحميل مستندات الملف الجاهزة من الخادم.';
    }
  }

  return (
    <HearingResultClient
      key={`${actor.id}:${hearing.id}`}
      actorId={actor.id}
      hearingId={hearing.id}
      initialVersion={hearing.version}
      hearingDate={dateIso}
      hearingTime={hearing.hearingTime}
      status={hearing.status}
      purpose={hearing.purpose}
      courtName={hearing.proceeding.court.name}
      circuit={hearing.proceeding.circuit}
      matterId={hearing.proceeding.matterId}
      matterFileCode={hearing.proceeding.matter.fileCode}
      proceedingInstance={hearing.proceeding.instance}
      proceedingNumber={hearing.proceeding.numberText}
      proceedingYear={hearing.proceeding.yearLabel}
      matterTitle={hearing.proceeding.matter.title}
      proceedingId={hearing.proceedingId}
      canReadDocuments={canReadDocuments}
      availableDocuments={availableDocuments}
      documentsLoadError={documentsLoadError}
      documentsOverflow={documentsOverflow}
      totalMatterDocuments={totalMatterDocuments}
      serverCairoToday={serverCairoToday}
      otherScheduledHearings={otherScheduledHearings}
      returnTo={safeReturnTo}
      history={hearing.results.map(({ revision, decisionText, correctionReason }) => ({ revision, decisionText, correctionReason }))}
      nextHearing={nextHearing && {
        id: nextHearing.id,
        date: nextDateIso!,
        status: nextHearing.status,
        duplicateDateWarning: nextHearingDuplicateDateWarning,
      }}
      latestResult={
        latestResult
          ? {
              id: latestResult.id,
              decisionText: latestResult.decisionText,
              revision: latestResult.revision,
              correctionReason: latestResult.correctionReason,
              recordedAt: latestResult.recordedAt.toISOString(),
              decisionDocumentId: canReadDocuments ? (latestResult.decisionDocumentId ?? null) : null,
              decisionDocument: canReadDocuments ? mapLinkableDocumentSummary(rawDecisionDoc) : null,
            }
          : null
      }
    />
  );
}
