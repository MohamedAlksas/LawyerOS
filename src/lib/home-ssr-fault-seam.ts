export const HOME_SSR_FAULT_HEADER = 'x-test-home-ssr-fault';
export const HOME_SSR_OVERVIEW_ERROR_VALUE = 'overview_error';

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const HTTP_ONLY_PROTOCOLS = new Set(['http:']);
const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);

function isLoopbackUrl(raw: string | undefined, allowedProtocols: ReadonlySet<string>): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return allowedProtocols.has(parsed.protocol) && LOOPBACK_HOSTNAMES.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Defense-in-depth gate for the test-only SSR home overview fault seam.
 * Always fails closed unless explicit opt-in, test/playwright-t04 runtime,
 * loopback HOST, loopback HTTP BETTER_AUTH_URL, and loopback TEST_DATABASE_URL
 * are all satisfied.
 */
export function isHomeOverviewSsrFaultSeamEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  if (env.LAWOFFICE_ALLOW_HOME_SSR_FAULT_SEAM !== '1') return false;
  if (env.NODE_ENV !== 'test' && env.LAWOFFICE_E2E_RUNTIME !== 'playwright-t04') return false;
  if (env.HOST !== '127.0.0.1' && env.HOST !== 'localhost') return false;
  if (!isLoopbackUrl(env.BETTER_AUTH_URL, HTTP_ONLY_PROTOCOLS)) return false;
  if (!isLoopbackUrl(env.TEST_DATABASE_URL, POSTGRES_PROTOCOLS)) return false;
  return true;
}

/**
 * Returns true only when all seam guards pass AND the fault header matches
 * `overview_error` exactly.
 */
export function shouldSimulateHomeOverviewSsrFailure(
  env: Readonly<Record<string, string | undefined>> = process.env,
  faultHeader: string | null | undefined = null
): boolean {
  return isHomeOverviewSsrFaultSeamEnabled(env) && faultHeader === HOME_SSR_OVERVIEW_ERROR_VALUE;
}
