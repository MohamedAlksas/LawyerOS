import { getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { isRestoreModeEnvActive } from '@/lib/env';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError } from '@/modules/identity/types';
import { teamEnabled } from '@/modules/identity/team/gate';
import { manageTeam, TeamConflict } from '@/modules/identity/team/service';
import { enrollLawyer } from '@/modules/identity/team/enrollment';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';

function reply(status: number, body: unknown) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

// Closed until the integration review. Tokens are accepted only in a JSON body.
export async function POST(request: Request) {
  if (!teamEnabled() || isRestoreModeEnvActive()) return reply(404, { error: 'UNAVAILABLE' });
  const origins = getTrustedOrigins();
  const site = request.headers.get('sec-fetch-site');
  if (
    !origins.has(request.headers.get('origin') ?? '') ||
    !isTrustedHostHeader(request.headers.get('host') ?? '', origins) ||
    (site !== null && site !== 'same-origin') ||
    request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json'
  ) {
    return reply(403, { error: 'FORBIDDEN' });
  }
  try {
    const input = await request.json();
    if (input?.operation === 'begin' || input?.operation === 'finish') {
      return reply(200, await enrollLawyer(input));
    }
    const actor = await requireActor({
      headers: request.headers,
      requiredPermission: 'MANAGE_SECURITY',
    });
    return reply(200, await manageTeam(actor, input));
  } catch (err) {
    if (
      err instanceof TeamConflict ||
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
    ) {
      return reply(409, { error: 'TEAM_CONFLICT' });
    }
    if (err instanceof AuthenticationError && err.code === 'SESSION_NOT_FRESH')
      return reply(403, { error: err.code });
    if (err instanceof ZodError || err instanceof SyntaxError)
      return reply(400, { error: 'INVALID_INPUT' });
    return reply(403, { error: 'FORBIDDEN' });
  }
}
