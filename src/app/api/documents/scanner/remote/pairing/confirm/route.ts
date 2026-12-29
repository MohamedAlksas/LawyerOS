import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  parseJsonMutationBody,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentMutationOrigin,
} from '@/modules/documents/scanner-http';
import { confirmRemotePairingChallenge } from '@/modules/documents/scanner-remote-service';
import type { ConfirmRemotePairingChallengeInput } from '@/modules/documents/scanner-types';

export async function POST(request: Request) {
  try {
    const originRejection = verifyDocumentMutationOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'WRITE_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: false });
    const body = await parseJsonMutationBody(request);
    const data = await confirmRemotePairingChallenge(
      actor,
      body as unknown as ConfirmRemotePairingChallengeInput,
      { origin }
    );
    return NextResponse.json({ success: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}
