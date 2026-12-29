import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  assertRemoteHelperRequest,
  parseJsonMutationBody,
  remoteHelperErrorResponse,
} from '@/modules/documents/scanner-http';
import { claimRemotePairingChallenge } from '@/modules/documents/scanner-remote-service';

export async function POST(request: Request) {
  try {
    const reqMeta = assertRemoteHelperRequest(request);
    const body = await parseJsonMutationBody(request);
    const data = await claimRemotePairingChallenge(body, {
      origin: reqMeta.origin,
      clientKey: reqMeta.clientKey,
    });
    return NextResponse.json({ ok: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return remoteHelperErrorResponse(error);
  }
}
