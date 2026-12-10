import React from 'react';
import { assertAuthorized } from '@/modules/identity/authorize';
import { redirectOnAuthError } from '@/modules/identity/auth-redirect';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { getImportTemplateSpec, listImportBatches } from '@/modules/operations';
import { ImportsWorkspace } from '@/components/imports/imports-workspace';

export const metadata = {
  title: 'استيراد البيانات — LawOffice OS',
};

export default async function ImportsPage() {
  let actor;
  try {
    actor = await requireActor({ requiredPermission: 'WRITE_CLIENT_DATA' });
    assertAuthorized(actor, 'READ_CLIENT_DATA');
  } catch (error) {
    if (error instanceof AuthenticationError) {
      await redirectOnAuthError(error, '/imports');
    }
    if (error instanceof AuthorizationError) {
      return (
        <div
          role="alert"
          data-testid="imports-forbidden"
          className="max-w-4xl mx-auto p-6 bg-white rounded-[6px] border border-red-200 text-[#A4262C]"
        >
          <h1 className="text-xl font-bold mb-2">وصول مرفوض</h1>
          <p>لا تمتلك الصلاحيات الكافية لاستيراد بيانات القضايا أو الاطلاع على دفعات الترحيل.</p>
        </div>
      );
    }
    throw error;
  }

  const [initialBatches, templateSpec] = await Promise.all([
    listImportBatches(actor, 20),
    Promise.resolve(getImportTemplateSpec()),
  ]);

  return (
    <ImportsWorkspace
      initialBatches={initialBatches}
      templateSpec={templateSpec}
    />
  );
}