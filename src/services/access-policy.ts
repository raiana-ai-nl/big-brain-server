import type { AppConfig } from '../config.js';
import type { VerifiedIdentity } from '../types/identity.js';

/**
 * Application-level authorisation: which verified Firebase users may use
 * this brain. With no allow-lists configured every verified user of the
 * Firebase project is allowed (convenient for a hackathon; restrict before
 * exposing the server beyond a trusted LAN).
 */
export class AccessPolicy {
  constructor(private readonly access: AppConfig['access']) {}

  get isOpen(): boolean {
    const a = this.access;
    return a.allowedUids.length === 0 && a.allowedEmails.length === 0 && a.allowedEmailDomains.length === 0;
  }

  isAllowed(identity: VerifiedIdentity): boolean {
    const a = this.access;
    const email = identity.email?.toLowerCase();
    if (a.requireEmailVerified && !identity.emailVerified) return false;
    if (this.isOpen) return true;
    if (a.allowedUids.includes(identity.uid)) return true;
    // Email-based rules only count for verified addresses.
    if (email && identity.emailVerified) {
      if (a.allowedEmails.includes(email)) return true;
      const domain = email.split('@')[1];
      if (domain && a.allowedEmailDomains.includes(domain)) return true;
    }
    return false;
  }
}
