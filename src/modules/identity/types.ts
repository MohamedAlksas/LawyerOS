export type UserRole = 'OWNER' | 'MAINTAINER';

// A lawyer never inherits an existing broad Actor. Later scoped consumers
// must opt in individually before the team rollout can be enabled.
export function isLegacyRole(role: unknown): role is UserRole {
  return role === 'OWNER' || role === 'MAINTAINER';
}

export const permissions = Object.freeze([
  'READ_OPERATIONS', 'MANAGE_OPERATIONS', 'READ_CLIENT_DATA', 'WRITE_CLIENT_DATA',
  'READ_FINANCE', 'WRITE_FINANCE', 'READ_DOCUMENTS', 'WRITE_DOCUMENTS',
  'MANAGE_SECURITY', 'EXPORT_DATA',
] as const);
export type Permission = typeof permissions[number];

export interface Actor {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  sessionId: string;
  twoFactorVerified: boolean;
  rememberedBrowserId?: string | null;
}

export type AuthErrorCode =
  | 'UNAUTHENTICATED'
  | 'MFA_REQUIRED'
  | 'SESSION_EXPIRED'
  | 'SESSION_INACTIVE'
  | 'SESSION_NOT_FRESH'
  | 'INVALID_CREDENTIALS'
  | 'PASSKEY_UV_REQUIRED'
  | 'RATE_LIMITED'
  | 'ACCOUNT_LOCKED';

export class AuthenticationError extends Error {
  public readonly code: AuthErrorCode;
  public readonly remainingAttempts?: number;

  constructor(code: AuthErrorCode, message: string, remainingAttempts?: number) {
    super(message);
    this.name = 'AuthenticationError';
    this.code = code;
    if (remainingAttempts !== undefined) {
      this.remainingAttempts = remainingAttempts;
    }
  }
}

export class AuthorizationError extends Error {
  public readonly code: 'FORBIDDEN';

  constructor(message = 'غير مصرح للقيام بهذه العملية.') {
    super(message);
    this.name = 'AuthorizationError';
    this.code = 'FORBIDDEN';
  }
}

export type ProvisioningErrorCode =
  | 'OWNER_ALREADY_EXISTS'
  | 'BOOTSTRAP_ALREADY_CLOSED'
  | 'INVALID_INPUT'
  | 'ACCOUNT_LOCKED';

export class ProvisioningError extends Error {
  public readonly code: ProvisioningErrorCode;

  constructor(code: ProvisioningErrorCode, message: string) {
    super(message);
    this.name = 'ProvisioningError';
    this.code = code;
  }
}

export interface SessionInfo {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  isCurrent: boolean;
}
