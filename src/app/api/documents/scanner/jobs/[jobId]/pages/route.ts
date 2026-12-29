import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  parseJsonMutationBody,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentMutationOrigin,
} from '@/modules/documents/scanner-http';
import { mutateScanJobPages } from '@/modules/documents/scanner-service';
import type { MutateScanPagesInput } from '@/modules/documents/scanner-types';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const originRejection = verifyDocumentMutationOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'WRITE_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: false });
    const { jobId } = await params;
    const body = await parseJsonMutationBody(request);
    const data = await mutateScanJobPages(actor, jobId, body as unknown as MutateScanPagesInput, {
      origin,
    });
    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}
