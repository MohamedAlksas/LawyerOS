import { NextResponse } from 'next/server';
import {
  DOCUMENT_NO_STORE_HEADERS,
  assertRemoteHelperRequest,
  remoteHelperErrorResponse,
} from '@/modules/documents/scanner-http';
import {
  authenticateRemoteHelper,
  uploadRemoteScannedPage,
} from '@/modules/documents/scanner-remote-service';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const reqMeta = assertRemoteHelperRequest(request);
    const device = await authenticateRemoteHelper(reqMeta);
    const { jobId } = await params;
    const data = await uploadRemoteScannedPage(device, jobId, request);
    return NextResponse.json({ ok: true, data }, { headers: DOCUMENT_NO_STORE_HEADERS });
  } catch (error) {
    return remoteHelperErrorResponse(error);
  }
}
