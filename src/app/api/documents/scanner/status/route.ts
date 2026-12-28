import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentReadOrigin,
} from '@/modules/documents/scanner-http';
import { getScannerStatus } from '@/modules/documents/scanner-service';

export async function GET(request: Request) {
  try {
    const originRejection = verifyDocumentReadOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'READ_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: true });
    const data = await getScannerStatus(actor, { origin });
    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}
