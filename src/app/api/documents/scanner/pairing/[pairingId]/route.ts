import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentMutationOrigin,
} from '@/modules/documents/scanner-http';
import { unpairScannerDevice } from '@/modules/documents/scanner-service';

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ pairingId: string }> }
) {
  try {
    const originRejection = verifyDocumentMutationOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'WRITE_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: false });
    const { pairingId } = await params;
    const data = await unpairScannerDevice(actor, pairingId, { origin });
    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}
