import React from 'react';
import { redirect } from 'next/navigation';
import { requireActor } from '@/modules/identity/require-actor';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { searchParties } from '@/modules/parties/service';
import { PartyKind, PartyRoleFilter } from '@/modules/parties/types';
import { readParam } from '@/lib/search-params';
import { PartyListClient } from '@/components/parties/party-list-client';

export const metadata = {
  title: 'دليل الأطراف والموكلين — LawOffice OS',
};

interface PartiesPageProps {
  searchParams?: Promise<{
    query?: string | string[];
    q?: string | string[];
    kind?: string | string[];
    role?: string | string[];
    limit?: string | string[];
  }>;
}

export default async function PartiesPage({ searchParams }: PartiesPageProps) {
  const params = searchParams ? await searchParams : {};
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'READ_CLIENT_DATA' });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/parties');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div role="alert" className="max-w-4xl mx-auto p-6 bg-white rounded border border-red-200 text-[#A4262C]">
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية للوصول إلى دليل الأطراف.</p>
        </div>
      );
    }
    throw error;
  }

  const rawKind = readParam(params, 'kind')?.trim();
  const validKind: PartyKind | undefined =
    rawKind === 'PERSON' || rawKind === 'ORGANIZATION'
      ? rawKind
      : undefined;

  const rawRole = readParam(params, 'role')?.trim();
  const validRole: PartyRoleFilter | undefined =
    rawRole === 'CLIENT' || rawRole === 'OPPONENT'
      ? rawRole
      : undefined;

  const rawLimit = readParam(params, 'limit')?.trim();
  const parsedLimit = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 20;
  const validLimit = parsedLimit >= 1 && parsedLimit <= 100 ? parsedLimit : 20;

  if (params.query !== undefined || params.q !== undefined) {
    const sp = new URLSearchParams();
    if (validKind) sp.set('kind', validKind);
    if (validRole) sp.set('role', validRole);
    if (validLimit !== 20) sp.set('limit', String(validLimit));
    const qs = sp.toString();
    redirect(qs ? `/parties?${qs}` : '/parties');
  }

  let initialResult = null;
  let initialError: string | undefined;
  try {
    initialResult = await searchParties(actor, {
      kind: validKind,
      role: validRole,
      page: 1,
      limit: validLimit,
    });
  } catch {
    initialError = 'تعذر تحميل بيانات الأطراف. يرجى إعادة المحاولة.';
  }

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <PartyListClient
        key={`${actor.id}:${validKind ?? 'ALL'}:${validRole ?? 'ALL'}:${validLimit}`}
        initialResult={initialResult}
        initialError={initialError}
        initialKind={validKind}
        initialRole={validRole}
        initialLimit={validLimit}
      />
    </div>
  );
}
