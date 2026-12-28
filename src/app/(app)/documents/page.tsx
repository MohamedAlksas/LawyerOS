import React from 'react';
import { redirect } from 'next/navigation';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { authorize } from '@/modules/identity/authorize';
import { listDocuments } from '@/modules/documents/document-service';
import { DocumentType, type DocumentDTO } from '@/modules/documents/document-types';
import { toScannerUiConfig } from '@/modules/documents/scanner-types';
import { resolveScannerRuntimePolicy } from '@/modules/scanner/release-guard';
import { listSelectableMatters } from '@/modules/productivity';
import type { SelectableMatterOptionDTO } from '@/modules/productivity/productivity-types';
import { getClientProfile, searchParties } from '@/modules/parties/service';
import { getMatter } from '@/modules/matters/matter-service';
import { readParam } from '@/lib/search-params';
import { DocumentsView } from '@/components/documents/documents-view';
import type { SelectablePartyOption } from '@/components/documents/document-ui-helpers';

export const metadata = {
  title: 'المستندات',
};

const UUID_REGEX = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

interface DocumentsPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function DocumentsPage({ searchParams }: DocumentsPageProps) {
  const params = searchParams ? await searchParams : {};
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_DOCUMENTS' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/documents');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div
          role="alert"
          data-testid="documents-forbidden"
          className="max-w-4xl mx-auto p-6 bg-white rounded-[9px] border border-red-200 text-[#A4262C]"
        >
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض أرشيف المستندات.</p>
        </div>
      );
    }
    throw error;
  }

  const canReadClientData = authorize(actor, 'READ_CLIENT_DATA');
  const canWriteDocuments = authorize(actor, 'WRITE_DOCUMENTS');
  const scannerUiConfig = toScannerUiConfig(resolveScannerRuntimePolicy());

  const rawMatterId = readParam(params, 'matterId')?.trim();
  const rawPartyId = readParam(params, 'partyId')?.trim();
  const rawDocType = readParam(params, 'documentType')?.trim();

  const matterId = rawMatterId && UUID_REGEX.test(rawMatterId) ? rawMatterId : undefined;
  // A document is linked to a matter or a party, never both; the matter filter wins.
  const partyId = !matterId && rawPartyId && UUID_REGEX.test(rawPartyId) ? rawPartyId : undefined;
  const documentType =
    rawDocType && (Object.values(DocumentType) as string[]).includes(rawDocType)
      ? (rawDocType as DocumentType)
      : undefined;

  const rawPage = Number(readParam(params, 'page')?.trim());
  const requestedPage =
    Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(rawPage, 1000) : 1;

  if (params.q !== undefined || params.query !== undefined) {
    const sp = new URLSearchParams();
    if (documentType) sp.set('documentType', documentType);
    if (matterId) sp.set('matterId', matterId);
    if (partyId) sp.set('partyId', partyId);
    if (requestedPage > 1) sp.set('page', String(requestedPage));
    const qs = sp.toString();
    redirect(qs ? `/documents?${qs}` : '/documents');
  }

  let initialDocuments: DocumentDTO[] = [];
  let initialTotal = 0;
  let initialPage = requestedPage;
  let initialTotalPages = 1;
  let selectableMatters: SelectableMatterOptionDTO[] = [];
  let selectableParties: SelectablePartyOption[] = [];
  let initialError: string | undefined;

  try {
    const [docsResult, matters, partiesResult] = await Promise.all([
      listDocuments(actor, {
        ...(matterId ? { matterId } : {}),
        ...(partyId ? { partyId } : {}),
        ...(documentType ? { documentType } : {}),
        page: requestedPage,
        limit: 50,
      }),
      canReadClientData ? listSelectableMatters(actor) : Promise.resolve([]),
      canReadClientData ? searchParties(actor, { limit: 100 }) : Promise.resolve({ parties: [] }),
    ]);

    initialDocuments = docsResult.documents;
    initialTotal = docsResult.total;
    initialPage = docsResult.page;
    initialTotalPages = Math.max(1, docsResult.totalPages);
    selectableMatters = matters;
    if (matterId && canReadClientData && !selectableMatters.some((m) => m.id === matterId)) {
      const selectedMatter = await getMatter(matterId, actor).catch(() => null);
      if (selectedMatter && !selectedMatter.archivedAt && selectedMatter.status !== 'ARCHIVED') {
        selectableMatters = [
          {
            id: selectedMatter.id,
            fileCode: selectedMatter.fileCode,
            title: selectedMatter.title,
            status: selectedMatter.status,
            proceedings: (selectedMatter.proceedings ?? [])
              .filter((pr) => !pr.archivedAt)
              .map((pr) => ({
                id: pr.id,
                label: `${pr.courtName} — ${pr.numberText && pr.yearLabel ? `${pr.numberText}/${pr.yearLabel}` : 'قيد مسودة'}`,
                courtId: pr.courtId,
                courtName: pr.courtName,
              })),
          },
          ...selectableMatters,
        ];
      }
    }
    selectableParties = partiesResult.parties.map((party) => ({
      id: party.id,
      name: party.name,
      kind: party.kind,
    }));
    if (partyId && canReadClientData && !selectableParties.some((p) => p.id === partyId)) {
      const selectedParty = await getClientProfile(actor, partyId).catch(() => null);
      if (selectedParty && !selectedParty.archivedAt) {
        selectableParties.unshift({
          id: selectedParty.id,
          name: selectedParty.name,
          kind: selectedParty.kind,
        });
      }
    }
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return (
        <div
          role="alert"
          data-testid="documents-forbidden"
          className="max-w-4xl mx-auto p-6 bg-white rounded-[9px] border border-red-200 text-[#A4262C]"
        >
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض أرشيف المستندات.</p>
        </div>
      );
    }
    console.error('[Documents page] Failed to load documents workspace');
    initialError = 'تعذر تحميل قائمة المستندات من الخادم.';
  }

  return (
    <div className="max-w-5xl mx-auto">
      <DocumentsView
        key={`${actor.id}:${matterId ?? ''}:${partyId ?? ''}:${documentType ?? ''}:${requestedPage}`}
        initialDocuments={initialDocuments}
        initialTotal={initialTotal}
        initialPage={initialPage}
        initialTotalPages={initialTotalPages}
        selectableMatters={selectableMatters}
        selectableParties={selectableParties}
        canWriteDocuments={canWriteDocuments}
        scannerUiConfig={scannerUiConfig}
        sessionId={actor.sessionId}
        initialFilters={{
          matterId,
          partyId,
          documentType,
        }}
        initialError={initialError}
      />
    </div>
  );
}
