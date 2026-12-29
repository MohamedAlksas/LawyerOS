import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  extractTrustedRequestOrigin,
  parseJsonMutationBody,
  requireDocumentActor,
  scannerHttpErrorResponse,
  verifyDocumentMutationOrigin,
} from '@/modules/documents/scanner-http';
import { createRemotePairingChallenge } from '@/modules/documents/scanner-remote-service';
import type { CreateRemotePairingChallengeInput } from '@/modules/documents/scanner-types';

export async function POST(request: Request) {
  try {
    const originRejection = verifyDocumentMutationOrigin(request);
    if (originRejection) return originRejection;

    const actor = await requireDocumentActor(request, 'WRITE_DOCUMENTS');
    const origin = extractTrustedRequestOrigin(request, { allowFallback: false });
    const rawContentType = request.headers.get('content-type');
    let body: Record<string, unknown> = {};
    if (rawContentType !== null) {
      body = await parseJsonMutationBody(request, { allowEmpty: true });
    }
    const data = await createRemotePairingChallenge(
      actor,
      body as unknown as CreateRemotePairingChallengeInput,
      { origin }
    );
    return NextResponse.json(
      { success: true, data },
      { status: 201, headers: DOCUMENT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return scannerHttpErrorResponse(error);
  }
}
