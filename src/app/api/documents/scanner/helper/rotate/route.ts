import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  assertRemoteHelperRequest,
  parseJsonMutationBody,
  remoteHelperErrorResponse,
} from '@/modules/documents/scanner-http';
import {
  authenticateRemoteHelper,
  rotateRemoteDeviceToken,
} from '@/modules/documents/scanner-remote-service';

export async function POST(request: Request) {
  try {
    const reqMeta = assertRemoteHelperRequest(request);
    const device = await authenticateRemoteHelper(reqMeta);
    const rawContentType = request.headers.get('content-type');
    if (rawContentType !== null) {
      await parseJsonMutationBody(request, { allowEmpty: true });
    }
    const data = await rotateRemoteDeviceToken(device);
    return NextResponse.json({ ok: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return remoteHelperErrorResponse(error);
  }
}
