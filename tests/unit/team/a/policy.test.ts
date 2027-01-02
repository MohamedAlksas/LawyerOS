import { describe, expect, it } from 'vitest';
import { authorize } from '@/modules/identity/authorize';
import type { Actor, Permission } from '@/modules/identity/types';

describe('legacy actor boundary', () => {
  it('denies unknown operations even when a caller presents an owner', () => {
    expect(authorize({ role: 'OWNER' } as Actor, 'UNKNOWN' as Permission)).toBe(false);
  });
});
