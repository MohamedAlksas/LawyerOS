import { NextResponse } from 'next/server';
import {
  EXPORT_NO_STORE_HEADERS,
  exportHttpErrorResponse,
  listExportJobs,
  requestExport,
  requireExportActor,
  sanitizeExportRequestId,
  verifyExportMutationOrigin,
  verifyExportReadOrigin,
} from '@/modules/operations';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  const originErr = verifyExportReadOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireExportActor(request, 'EXPORT_DATA');
    const url = new URL(request.url);
    const limit = url.searchParams.get('limit');
    const status = url.searchParams.get('status') ?? undefined;
    const reportType = url.searchParams.get('reportType') ?? undefined;
    const jobs = await listExportJobs(actor, {
      ...(limit ? { limit: Number(limit) } : {}),
      ...(status ? { status: status as never } : {}),
      ...(reportType ? { reportType: reportType as never } : {}),
    });
    return NextResponse.json({ success: true, jobs }, { status: 200, headers: EXPORT_NO_STORE_HEADERS });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const originErr = verifyExportMutationOrigin(request);
  if (originErr) return originErr;

  try {
    const actor = await requireExportActor(request, 'EXPORT_DATA');
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { success: false, code: 'VALIDATION_ERROR', error: 'بيانات طلب التصدير غير صالحة.' },
        { status: 400, headers: EXPORT_NO_STORE_HEADERS }
      );
    }
    const requestId = sanitizeExportRequestId(request.headers.get('x-request-id'));
    const job = await requestExport(actor, body as never, { requestId });
    return NextResponse.json({ success: true, job }, { status: 202, headers: EXPORT_NO_STORE_HEADERS });
  } catch (error) {
    return exportHttpErrorResponse(error);
  }
}