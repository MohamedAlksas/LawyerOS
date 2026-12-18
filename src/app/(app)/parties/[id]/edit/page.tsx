import React from 'react';
import { notFound } from 'next/navigation';
import { GuardedLink as Link } from '@/components/navigation-guard';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { getClientProfile, NotFoundError } from '@/modules/parties/service';
import { ValidationError } from '@/modules/parties/validation';
import { PartyForm } from '@/components/parties/party-form';
import { EmptyStateContainer } from '@/components/presentation-state';

interface PartyEditPageProps {
  params: Promise<{
    id: string;
  }>;
}

export const metadata = { title: 'تعديل بيانات الطرف — LawOffice OS' };

const UUID_REGEX = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

export default async function PartyEditPage({ params }: PartyEditPageProps) {
  const { id } = await params;
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'WRITE_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, UUID_REGEX.test(id) ? `/parties/${id}/edit` : undefined);
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لتعديل بيانات هذا الطرف.</p>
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
            description="لم يتم العثور على الطرف المطلوب لتعديله."
            action={
              <Link
                href="/parties"
                className="px-4 py-2 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] min-h-[44px] flex items-center justify-center"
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

  // Gate edit route on active state: archived parties cannot be edited
  if (party.archivedAt) {
    return (
      <div className="max-w-3xl mx-auto py-12" dir="rtl" lang="ar-EG">
        <EmptyStateContainer
          icon=""
          headingLevel="h1"
          title="الطرف مؤرشف"
          description="لا يمكن تعديل بيانات طرف مؤرشف. يتاح الاطلاع على بياناته فقط في وضع القراءة."
          action={
            <Link
              href={`/parties/${party.id}`}
              className="px-4 py-2 bg-[#15594B] text-white text-xs font-semibold rounded-[9px] min-h-[44px] flex items-center justify-center"
            >
              العودة لصفحة الطرف
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Header & Breadcrumb */}
      <div className="space-y-1 pb-4 border-b border-[#E1E5DF]">
        <nav aria-label="مسار التصفح" className="text-xs text-[#586B65] flex items-center gap-1.5">
          <Link href="/parties" className="hover:text-[#15594B] hover:underline">
            دليل الأطراف
          </Link>
          <span aria-hidden="true">/</span>
          <Link href={`/parties/${party.id}`} className="hover:text-[#15594B] hover:underline">
            {party.name}
          </Link>
          <span aria-hidden="true">/</span>
          <span className="text-[#182E2A] font-medium">تعديل البيانات</span>
        </nav>
        <h1 className="text-2xl font-bold text-[#182E2A] tracking-tight">
          تعديل بيانات: {party.name}
        </h1>
        <p className="text-sm text-[#586B65]">
          تحديث معلومات الاتصال، أو العنوان، أو الملاحظات مع الحماية ضد التضارب المتزامن
        </p>
      </div>

      {/* Main Party Form in Edit Mode */}
      <PartyForm key={`${actor.id}:${party.id}`} ownerId={actor.id} party={party} />
    </div>
  );
}
