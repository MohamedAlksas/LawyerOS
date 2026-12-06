function unquoteCookieValue(val: string): string {
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    return val.slice(1, -1);
  }
  return val;
}

/**
 * Strips cookies whose trimmed name matches `namesToStrip`, matching RFC / better-call
 * `parseCookies()` behavior (e.g. `better-auth.session_token =value` with spaces around `=`).
 */
export function stripCookiesByName(
  cookieHeader: string | null,
  namesToStrip: ReadonlySet<string>
): string | null {
  if (!cookieHeader) return cookieHeader;
  return cookieHeader
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry) return false;
      const eqIdx = entry.indexOf('=');
      if (eqIdx === -1) return true;
      const name = entry.slice(0, eqIdx).trim();
      return !namesToStrip.has(name);
    })
    .join('; ');
}

/**
 * Checks whether any cookie in `cookieHeader` has a trimmed name in `names`
 * and a non-empty (unquoted) value.
 */
export function hasNonEmptyCookie(
  cookieHeader: string | null | undefined,
  names: ReadonlySet<string>
): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(';').some((entry) => {
    const trimmed = entry.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) return false;
    const name = trimmed.slice(0, eqIdx).trim();
    if (!names.has(name)) return false;
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    return unquoteCookieValue(rawVal).trim().length > 0;
  });
}
