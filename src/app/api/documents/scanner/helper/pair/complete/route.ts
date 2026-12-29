import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  assertRemoteHelperRequest,
  parseJsonMutationBody,
  remoteHelperErrorResponse,
} from '@/modules/documents/scanner-http';
import { completeRemotePairingChallenge } from '@/modules/documents/scanner-remote-service';

export async function POST(request: Request) {
  try {
    const reqMeta = assertRemoteHelperRequest(request);
    const body = await parseJsonMutationBody(request);
    const data = await completeRemotePairingChallenge(body, {
      origin: reqMeta.origin,
      clientKey: reqMeta.clientKey,
    });
    if (data.pending) {
      return NextResponse.json(
        { ok: true, data },
        { status: 202, headers: DOCUMENT_NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      {
        ok: true,
        data: {
          deviceId: data.deviceId,
          deviceToken: data.deviceToken,
          origin: data.origin,
          deviceLabel: data.deviceLabel,
        },
      },
      { headers: DOCUMENT_NO_STORE_HEADERS }
    );
  } catch (error) {
    return remoteHelperErrorResponse(error);
  }
}
