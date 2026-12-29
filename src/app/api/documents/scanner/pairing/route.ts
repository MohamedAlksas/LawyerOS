import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  parseJsonMutationBody,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentMutationOrigin,
} from '@/modules/documents/scanner-http';
import { pairScannerDevice } from '@/modules/documents/scanner-service';
import type { PairScannerInput } from '@/modules/documents/scanner-types';

export async function POST(request: Request) {
  try {
    const originRejection = verifyDocumentMutationOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'WRITE_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: false });
    const body = await parseJsonMutationBody(request, { allowEmpty: true });
    const data = await pairScannerDevice(actor, body as unknown as PairScannerInput, { origin });
    return NextResponse.json(
      { success: true, data },
      { status: 201, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}
