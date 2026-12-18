import { NextResponse } from 'next/server';
import { checkDatabaseReadiness } from '@/lib/db';
import { getSanitizedReadinessSummary } from '@/modules/operations';

export const dynamic = 'force-dynamic';

const READY_HEADERS = {
  'Cache-Control': 'private, no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET() {
  try {
    const readiness = await checkDatabaseReadiness(3000);

    if (!readiness.ok) {
      return NextResponse.json(
        {
          status: 'fail',
          check: 'readiness',
          timestamp: new Date().toISOString(),
          database: {
            status: 'disconnected',
            error: readiness.error ?? 'Database unavailable',
            latencyMs: readiness.latencyMs,
          },
        },
        {
          status: 503,
          headers: READY_HEADERS,
        }
      );
    }

    const summary = await getSanitizedReadinessSummary();

    return NextResponse.json(
      {
        status: 'pass',
        check: 'readiness',
        timestamp: new Date().toISOString(),
        database: {
          status: 'connected',
          latencyMs: readiness.latencyMs,
        },
        operationalStatus: summary.operationalStatus,
        checks: {
          worker: {
            status: summary.worker.status,
            restoreMode: summary.worker.restoreMode,
            ageSeconds: summary.worker.ageSeconds,
            staleThresholdSeconds: summary.worker.staleThresholdSeconds,
            lastErrorCode: summary.worker.lastErrorCode,
          },
          disk: {
            status: summary.disk.status,
            maxUsedPercent: summary.disk.maxUsedPercent,
            warnPercent: summary.disk.warnPercent,
            urgentPercent: summary.disk.urgentPercent,
          },
          backup: {
            status: summary.backup.status,
            reasonCode: summary.backup.reasonCode,
            ageHours: summary.backup.ageHours,
            maxAgeHours: summary.backup.maxAgeHours,
          },
        },
      },
      {
        status: 200,
        headers: READY_HEADERS,
      }
    );
  } catch (error: unknown) {
    const safeError =
      error instanceof Error && error.name === 'EnvironmentValidationError'
        ? 'Database configuration missing or invalid'
        : 'Database readiness check failed';

    return NextResponse.json(
      {
        status: 'fail',
        check: 'readiness',
        timestamp: new Date().toISOString(),
        database: {
          status: 'disconnected',
          error: safeError,
          latencyMs: 0,
        },
      },
      {
        status: 503,
        headers: READY_HEADERS,
      }
    );
  }
}
