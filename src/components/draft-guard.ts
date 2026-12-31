export interface DraftGuardSnapshot {
  readonly key: string;
  readonly expectedPathname: string;
  readonly mountId: number;
  readonly instanceToken: string | number | undefined;
}

export interface DraftGuardLiveState {
  readonly mounted: boolean;
  readonly mountId: number;
  readonly currentPathname: string | null;
  readonly currentKey: string;
  readonly currentInstanceToken: string | number | undefined;
}

export function composeDraftKey(ownerId: string, scopeKey: string): string {
  return `${ownerId}:${scopeKey}`;
}

export function createDraftGuard(params: {
  key: string;
  expectedPathname: string;
  mountId: number;
  instanceToken: string | number | undefined;
}): DraftGuardSnapshot {
  return Object.freeze({
    key: params.key,
    expectedPathname: params.expectedPathname,
    mountId: params.mountId,
    instanceToken: params.instanceToken,
  });
}

export function isDraftGuardCurrent(
  guard: DraftGuardSnapshot,
  live: DraftGuardLiveState
): boolean {
  return (
    live.mounted &&
    live.mountId === guard.mountId &&
    live.currentPathname !== null &&
    live.currentPathname === guard.expectedPathname &&
    live.currentKey === guard.key &&
    live.currentInstanceToken === guard.instanceToken
  );
}

export function clearDraftIfMatch<T>(
  drafts: Map<string, unknown> | null | undefined,
  key: string,
  predicate: (current: T | undefined) => boolean
): boolean {
  if (!drafts) return false;
  const current = drafts.get(key) as T | undefined;
  if (predicate(current)) {
    drafts.delete(key);
    return true;
  }
  return false;
}