import { NextResponse } from 'next/server';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { getAuthorizedOperationalStatus } from '@/modules/operations';

export const dynamic = 'force-dynamic';

const STATUS_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(request: Request) {
  try {
    const actor = await requireActor({
      headers: request.headers,
      requiredPermission: 'READ_OPERATIONS',
    });

    const status = await getAuthorizedOperationalStatus(actor);
    return NextResponse.json(status, {
      status: 200,
      headers: STATUS_HEADERS,
    });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        {
          error: {
            code: error.code,
            message: error.message,
          },
        },
        {
          status: 401,
          headers: STATUS_HEADERS,
        }
      );
    }

    if (error instanceof AuthorizationError) {
      return NextResponse.json(
        {
          error: {
            code: error.code,
            message: error.message,
          },
        },
        {
          status: 403,
          headers: STATUS_HEADERS,
        }
      );
    }

    return NextResponse.json(
      {
        error: {
          code: 'OPERATIONAL_STATUS_UNAVAILABLE',
          message: 'تعذر قراءة حالة التشغيل الحالية.',
        },
      },
      {
        status: 503,
        headers: STATUS_HEADERS,
      }
    );
  }
}