import { isRestoreModeEnvActive } from '@/lib/env';
import { AuthorizationError } from '../types';

// Opening this requires a separate reviewed integration after B–F. An environment
// variable, client flag or stale backup alone must never activate team access.
export function teamEnabled(): boolean {
  return false;
}

export function requireTeam() {
  if (!teamEnabled() || isRestoreModeEnvActive()) throw new AuthorizationError();
}
