// Canonical UUID v1-v5/random pattern (8-4-4-4-12 hex with hyphens)
const UUID_SEGMENT = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

const ALLOWED_EXACT_ROUTES = new Set([
  '/',
  '/today',
  '/agenda',
  '/inbox',
  '/tasks',
  '/deadlines',
  '/documents',
  '/finance',
  '/reports',
  '/imports',
  '/search',
  '/matters',
  '/matters/new',
  '/parties',
  '/parties/new',
  '/settings/reference',
  '/settings/security',
  '/settings/operations',
  '/offline',
]);

const ALLOWED_PATTERN_ROUTES = [
  new RegExp(`^/documents/${UUID_SEGMENT}$`),
  new RegExp(`^/matters/${UUID_SEGMENT}$`),
  new RegExp(`^/matters/${UUID_SEGMENT}/edit$`),
  new RegExp(`^/matters/${UUID_SEGMENT}/proceedings/new$`),
  new RegExp(`^/matters/${UUID_SEGMENT}/proceedings/${UUID_SEGMENT}$`),
  new RegExp(`^/matters/${UUID_SEGMENT}/proceedings/${UUID_SEGMENT}/edit$`),
  new RegExp(`^/hearings/${UUID_SEGMENT}$`),
  new RegExp(`^/hearings/${UUID_SEGMENT}/result$`),
  new RegExp(`^/parties/${UUID_SEGMENT}$`),
  new RegExp(`^/parties/${UUID_SEGMENT}/edit$`),
];

/**
 * Sanitizes and validates a requested return destination route (R04-06 / C21).
 * Strictly requires a local relative path, rejecting external schemes,
 * protocol-relative URLs, backslashes, control characters, and open redirect vectors.
 * Enforces an invariant check and supported route allowlist on the final candidate string.
 */
export function sanitizeReturnTo(raw: string | null | undefined, fallback: string = '/'): string {
  const safeFallback =
    typeof fallback === 'string' &&
    /^\/(?:[a-zA-Z0-9].*|\?.*)?$/.test(fallback) &&
    !fallback.includes('//') &&
    !fallback.includes('\\') &&
    !fallback.includes('://') &&
    !/(?:javascript|data|vbscript):/i.test(fallback) &&
    !/[\x00-\x1F\x7F]/.test(fallback)
      ? fallback
      : '/';
  if (!raw || typeof raw !== 'string') {
    return safeFallback;
  }

  // Reject control characters anywhere in the raw input immediately (fail-closed against CRLF / null-byte injection)
  if (/[\x00-\x1F\x7F]/.test(raw)) {
    return safeFallback;
  }

  const trimmed = raw.trim();

  // Must begin with a single forward slash and not multiple slashes or backslashes
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return safeFallback;
  }

  // Reject URL scheme indicators, backslashes, or pseudo-protocol schemes
  if (
    trimmed.includes('://') ||
    trimmed.includes('\\') ||
    /(?:javascript|data|vbscript):/i.test(trimmed)
  ) {
    return safeFallback;
  }

  try {
    const parsed = new URL(trimmed, 'http://127.0.0.1');
    // Ensure origin was not spoofed and path is local
    if (parsed.origin !== 'http://127.0.0.1') {
      return safeFallback;
    }

    const candidate = parsed.pathname + parsed.search;

    // Strict invariant check on final candidate:
    // 1. Strictly begins with a single '/' followed by an alphanumeric character, or ends immediately ('/'), or starts with query ('/?')
    // 2. Contains no consecutive slashes '//'
    // 3. Contains no backslashes '\'
    // 4. Contains no control characters or protocol schemes (including pseudo-protocols)
    if (
      !/^\/(?:[a-zA-Z0-9].*|\?.*)?$/.test(candidate) ||
      candidate.includes('//') ||
      candidate.includes('\\') ||
      candidate.includes('://') ||
      /(?:javascript|data|vbscript):/i.test(candidate) ||
      /[\x00-\x1F\x7F]/.test(candidate)
    ) {
      return safeFallback;
    }

    // Supported route allowlist check on pathname
    const pathname = parsed.pathname;
    const normalizedPath =
      pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;

    const isAllowedRoute =
      ALLOWED_EXACT_ROUTES.has(normalizedPath) ||
      ALLOWED_PATTERN_ROUTES.some((pattern) => pattern.test(normalizedPath));

    if (!isAllowedRoute) {
      return safeFallback;
    }

    return candidate;
  } catch {
    return safeFallback;
  }
}

const ALLOWED_MATTER_TABS = new Set([
  'overview',
  'parties',
  'proceedings',
  'hearings',
  'documents',
  'tasksDeadlines',
  'finance',
  'activity',
]);

/**
 * Sanitizes a contextual create-flow returnTo target for /tasks or /deadlines.
 * Rejects empty, invalid, self-referential, and mismatched matter UUID destinations.
 */
export function sanitizeContextualReturnTo(
  raw: string | null | undefined,
  expectedSelfPath: '/tasks' | '/deadlines',
  expectedMatterId?: string
): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const safe = sanitizeReturnTo(raw, expectedSelfPath);
  if (!safe) return undefined;

  try {
    const parsed = new URL(safe, 'http://127.0.0.1');
    const normalizedPath =
      parsed.pathname.length > 1 && parsed.pathname.endsWith('/')
        ? parsed.pathname.slice(0, -1)
        : parsed.pathname;

    if (normalizedPath === expectedSelfPath) {
      return undefined;
    }

    const matterMatch = new RegExp(`^/matters/(${UUID_SEGMENT})$`).exec(normalizedPath);
    if (matterMatch) {
      if (expectedMatterId && matterMatch[1].toLowerCase() !== expectedMatterId.toLowerCase()) {
        return undefined;
      }
      const rawTab = parsed.searchParams.get('tab');
      const safeTab = rawTab && ALLOWED_MATTER_TABS.has(rawTab) ? rawTab : null;
      return safeTab ? `/matters/${matterMatch[1]}?tab=${encodeURIComponent(safeTab)}` : `/matters/${matterMatch[1]}`;
    }

    return safe;
  } catch {
    return undefined;
  }
}

