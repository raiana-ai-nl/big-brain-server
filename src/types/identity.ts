/** A Firebase-verified caller. Only ever produced from a verified ID token. */
export interface VerifiedIdentity {
  uid: string;
  email: string | undefined;
  emailVerified: boolean;
  signInProvider: string | undefined;
}

/** Thrown by an IdentityVerifier when the token is missing, malformed, expired, revoked or otherwise invalid. */
export class InvalidTokenError extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = 'InvalidTokenError';
  }
}

/** Verifies bearer tokens. The production implementation wraps firebase-admin. */
export interface IdentityVerifier {
  verify(idToken: string): Promise<VerifiedIdentity>;
}
