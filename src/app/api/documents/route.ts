import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  documentHttpErrorResponse,
  requireDocumentActor,
  verifyDocumentReadOrigin,
} from '@/modules/documents/document-http';
import { listDocuments } from '@/modules/documents/document-service';
import { DocumentValidationError, type DocumentType } from '@/modules/documents/document-types';

function getSingleQueryParam(sp: URLSearchParams, name: string): string | null {
  const values = sp.getAll(name);
  if (values.length > 1) {
    throw new DocumentValidationError('معايير البحث في المستندات غير صالحة.', {
      [name]: 'لا يمكن تكرار نفس المعامل في الطلب.',
    });
  }
  return values[0] ?? null;
}

/** Absent/blank -> undefined; anything but a plain non-negative integer is rejected (range is enforced by the list schema). */
function parseIntegerParam(sp: URLSearchParams, name: 'page' | 'limit'): number | undefined {
  const raw = getSingleQueryParam(sp, name);
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (!/^\d{1,9}$/.test(trimmed)) {
    throw new DocumentValidationError('معايير البحث في المستندات غير صالحة.', {
      [name]: 'يجب أن تكون القيمة رقماً صحيحاً.',
    });
  }
  return Number(trimmed);
}

function parseBooleanParam(sp: URLSearchParams, name: 'includeArchived'): boolean | undefined {
  const raw = getSingleQueryParam(sp, name);
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  throw new DocumentValidationError('معايير البحث في المستندات غير صالحة.', {
    [name]: 'القيمة يجب أن تكون true أو false.',
  });
}

export async function GET(request: Request) {
  try {
    const originRejection = verifyDocumentReadOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'READ_DOCUMENTS');
    const sp = new URL(request.url).searchParams;
    const matterId = getSingleQueryParam(sp, 'matterId');
    const decisionForHearingId = getSingleQueryParam(sp, 'decisionForHearingId');
    const partyId = getSingleQueryParam(sp, 'partyId');
    const proceedingId = getSingleQueryParam(sp, 'proceedingId');
    const hearingId = getSingleQueryParam(sp, 'hearingId');
    const documentType = getSingleQueryParam(sp, 'documentType');
    const q = getSingleQueryParam(sp, 'q');
    const page = parseIntegerParam(sp, 'page');
    const limit = parseIntegerParam(sp, 'limit');
    const includeArchived = parseBooleanParam(sp, 'includeArchived');

    const data = await listDocuments(actor, {
      ...(matterId ? { matterId } : {}),
      ...(decisionForHearingId !== null ? { decisionForHearingId } : {}),
      ...(partyId ? { partyId } : {}),
      ...(proceedingId ? { proceedingId } : {}),
      ...(hearingId ? { hearingId } : {}),
      ...(documentType ? { documentType: documentType as DocumentType } : {}),
      ...(q ? { q } : {}),
      ...(includeArchived !== undefined ? { includeArchived } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return documentHttpErrorResponse(error);
  }
}
