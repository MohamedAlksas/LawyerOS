import { NextResponse } from 'next/server';
import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError } from '@/modules/identity/types';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const headers = {
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    Vary: 'Cookie, Origin, Host',
  };
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return new NextResponse(null, { status: 403, headers });
  }
  try {
    const trustedOrigins = getTrustedOrigins();
    const host = request.headers.get('host');
    if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
      return new NextResponse(null, { status: 403, headers });
    }
    const origin = request.headers.get('origin');
    if (origin !== null && !trustedOrigins.has(origin)) {
      return new NextResponse(null, { status: 403, headers });
    }
    const actor = await requireActor({ headers: request.headers, touchSession: false });
    return NextResponse.json({ actorId: actor.id, sessionId: actor.sessionId, role: actor.role, name: actor.name, email: actor.email }, { headers });
  } catch (error) {
    return new NextResponse(null, { status: error instanceof AuthenticationError ? 401 : 503, headers });
  }
}
