import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  assertRemoteHelperRequest,
  parseJsonMutationBody,
  remoteHelperErrorResponse,
} from '@/modules/documents/scanner-http';
import {
  authenticateRemoteHelper,
  claimRemoteScanBatch,
} from '@/modules/documents/scanner-remote-service';

export async function POST(request: Request) {
  try {
    const reqMeta = assertRemoteHelperRequest(request);
    const device = await authenticateRemoteHelper(reqMeta);
    const body = await parseJsonMutationBody(request);
    const data = await claimRemoteScanBatch(device, body);
    if (!data) {
      return new NextResponse(null, { status: 204, headers: DOCUMENT_NO_STORE_HEADERS });
    }
    return NextResponse.json({ ok: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return remoteHelperErrorResponse(error);
  }
}
