import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { getTrustedOrigins } from '@/lib/auth';
import { requireActor } from '@/modules/identity/require-actor';
import {
  type Actor,
  AuthenticationError,
  AuthorizationError,
} from '@/modules/identity/types';
import {
  isMaintenanceWriteBlockedError,
  RestoreDrillConflictError,
  RestoreDrillValidationError,
  recordReportedRestoreDrill,
} from '@/modules/operations';

export const dynamic = 'force-dynamic';

const MAX_DRILL_BODY_BYTES = 16_384;

const RESPONSE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
};

function errorResponse(status: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  return NextResponse.json(
    {
      error: {
        code,
        message,
      },
    },
    {
      status,
      headers: {
        ...RESPONSE_HEADERS,
        ...extraHeaders,
      },
    }
  );
}

function methodNotAllowed() {
  return new NextResponse(null, {
    status: 405,
    headers: {
      ...RESPONSE_HEADERS,
      Allow: 'POST',
    },
  });
}

function tokensEqualConstantTime(presented: string, configured: string): boolean {
  const presentedDigest = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const configuredDigest = crypto.createHash('sha256').update(configured, 'utf8').digest();
  return crypto.timingSafeEqual(presentedDigest, configuredDigest);
}

async function readBoundedJsonBody(request: Request): Promise<
  | { ok: true; value: unknown }
  | { ok: false; status: number; code: string; message: string }
> {
  const rawContentType = request.headers.get('content-type') ?? '';
  const mimeType = rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mimeType !== 'application/json') {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'يجب إرسال البيانات بصيغة application/json.',
    };
  }

  const rawLength = request.headers.get('content-length');
  if (rawLength !== null) {
    const parsedLength = Number(rawLength);
    if (!Number.isFinite(parsedLength) || parsedLength < 0) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_CONTENT_LENGTH',
        message: 'قيمة Content-Length غير صالحة.',
      };
    }
    if (parsedLength > MAX_DRILL_BODY_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'حجم تقرير تمرين الاستعادة يتجاوز الحد المسموح به.',
      };
    }
  }

  const reader = request.body?.getReader();
  if (!reader) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      message: 'جسم الطلب فارغ أو غير صالح.',
    };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_DRILL_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: 'حجم تقرير تمرين الاستعادة يتجاوز الحد المسموح به.',
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      message: 'جسم الطلب فارغ أو غير صالح.',
    };
  }

  const rawText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  try {
    return { ok: true, value: JSON.parse(rawText) as unknown };
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      message: 'تعذر تحليل بيانات JSON المرسلة.',
    };
  }
}

export async function POST(request: Request) {
  try {
    let actor: Actor;
    const authHeader = request.headers.get('authorization');

    if (authHeader !== null && authHeader.startsWith('Bearer ')) {
      const configuredToken = process.env.OPS_DRILL_REPORT_TOKEN?.trim() ?? '';
      const presentedToken = authHeader.slice('Bearer '.length).trim();
      if (
        configuredToken.length < 32 ||
        presentedToken.length === 0 ||
        !tokensEqualConstantTime(presentedToken, configuredToken)
      ) {
        return errorResponse(401, 'UNAUTHENTICATED', 'رمز التفويض غير صالح أو غير مفعّل.');
      }

      actor = {
        id: 'ops-drill-reporter',
        name: 'Ops Drill Reporter',
        email: 'ops-drill-reporter@system.local',
        role: 'MAINTAINER',
        sessionId: 'token-auth',
        twoFactorVerified: true,
      };
    } else {
      const origin = request.headers.get('origin');
      if (origin !== null) {
        const trustedOrigins = getTrustedOrigins();
        if (!trustedOrigins.has(origin)) {
          return errorResponse(403, 'FORBIDDEN', 'مصدر الطلب غير موثوق.');
        }
      }

      actor = await requireActor({
        headers: request.headers,
        requiredPermission: 'MANAGE_OPERATIONS',
      });
    }

    const parsedBody = await readBoundedJsonBody(request);
    if (!parsedBody.ok) {
      return errorResponse(parsedBody.status, parsedBody.code, parsedBody.message);
    }

    const result = await recordReportedRestoreDrill(actor, parsedBody.value);
    return NextResponse.json(result, {
      status: result.idempotentReplay ? 200 : 201,
      headers: RESPONSE_HEADERS,
    });
  } catch (error: unknown) {
    if (isMaintenanceWriteBlockedError(error)) {
      return errorResponse(503, error.code, error.message);
    }
    if (error instanceof AuthenticationError) {
      return errorResponse(401, error.code, error.message);
    }
    if (error instanceof AuthorizationError) {
      return errorResponse(403, error.code, error.message);
    }
    if (error instanceof RestoreDrillValidationError) {
      return errorResponse(400, error.code, error.message);
    }
    if (error instanceof RestoreDrillConflictError) {
      return errorResponse(409, error.code, error.message);
    }
    return errorResponse(
      503,
      'DRILL_REPORT_UNAVAILABLE',
      'تعذر تسجيل نتيجة تمرين الاستعادة حالياً.'
    );
  }
}

export async function GET() {
  return methodNotAllowed();
}

export async function PUT() {
  return methodNotAllowed();
}

export async function PATCH() {
  return methodNotAllowed();
}

export async function DELETE() {
  return methodNotAllowed();
}

export async function HEAD() {
  return methodNotAllowed();
}

export async function OPTIONS() {
  return methodNotAllowed();
}