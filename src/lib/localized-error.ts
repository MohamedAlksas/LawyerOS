/**
 * Typed error for localized Arabic server/API messages so raw browser
 * network/TypeError strings (e.g. "Failed to fetch") never leak into RTL alerts.
 */
export class LocalizedApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalizedApiError';
  }
}

export function toLocalizedErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof LocalizedApiError && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}
