import React from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { authorize } from '@/modules/identity/authorize';
import { listPartyLinkableDocuments } from '@/modules/documents/document-service';
import { getPartyMatterAssociations } from '@/modules/matters/matter-service';
import type { PartyMatterAssociationsResult } from '@/modules/matters/matter-types';
import { getClientProfile, NotFoundError } from '@/modules/parties/service';
import { ValidationError } from '@/modules/parties/validation';
import type { LinkableDocumentSummary } from '@/modules/parties/types';
import { PartyProfileClient } from '@/components/parties/party-profile-client';
import { EmptyStateContainer } from '@/components/presentation-state';

interface PartyDetailPageProps {
  params: Promise<{
    id: string;
  }>;
}

export const metadata = { title: 'ملف الطرف — LawOffice OS' };

const UUID_REGEX = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

export default async function PartyDetailPage({ params }: PartyDetailPageProps) {
  const { id } = await params;
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, UUID_REGEX.test(id) ? `/parties/${id}` : undefined);
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستعراض ملف هذا الطرف.</p>
        </div>
      );
    }
    throw error;
  }

  if (!UUID_REGEX.test(id)) {
    notFound();
  }

  let party;
  try {
    party = await getClientProfile(actor, id);
  } catch (error) {
    if (error instanceof ValidationError) {
      notFound();
    }
    if (error instanceof NotFoundError) {
      return (
        <div className="max-w-3xl mx-auto py-12">
          <EmptyStateContainer
            icon=""
            headingLevel="h1"
            title="الطرف غير موجود"
            description="لم يتم العثور على الطرف المطلوب. قد يكون تم حذفه أو أن المعرف غير صحيح."
            action={
              <Link
                href="/parties"
                className="px-4 py-2 bg-[#14566B] text-white text-xs font-semibold rounded-[6px] min-h-[44px] flex items-center justify-center"
              >
                العودة لدليل الأطراف
              </Link>
            }
          />
        </div>
      );
    }
    throw error;
  }

  const canReadDocuments = authorize(actor, 'READ_DOCUMENTS');
  const canReadFinance = authorize(actor, 'READ_FINANCE');
  let availablePoaDocuments: LinkableDocumentSummary[] = [];
  let poaDocumentsError: string | undefined;
  let initialMattersResult: PartyMatterAssociationsResult | undefined;
  let initialMattersError: string | undefined;

  const [poaDocsSettled, mattersSettled] = await Promise.allSettled([
    !party.archivedAt && canReadDocuments
      ? listPartyLinkableDocuments(actor, party.id)
      : Promise.resolve([] as LinkableDocumentSummary[]),
    getPartyMatterAssociations(actor, { partyId: party.id, limit: 50, offset: 0 }),
  ]);

  if (poaDocsSettled.status === 'fulfilled') {
    availablePoaDocuments = poaDocsSettled.value;
  } else {
    availablePoaDocuments = [];
    poaDocumentsError = 'تعذر تحميل المستندات المتاحة للربط بالتوكيل من الخادم.';
  }

  if (mattersSettled.status === 'fulfilled') {
    initialMattersResult = mattersSettled.value;
  } else {
    initialMattersError = 'تعذر تحميل ملفات القضايا المرتبطة بهذا الطرف.';
  }

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <PartyProfileClient
        key={`${actor.id}:${party.id}`}
        party={party}
        ownerId={actor.id}
        canReadDocuments={canReadDocuments}
        canReadFinance={canReadFinance}
        availablePoaDocuments={availablePoaDocuments}
        poaDocumentsError={poaDocumentsError}
        initialMattersResult={initialMattersResult}
        initialMattersError={initialMattersError}
      />
    </div>
  );
}
