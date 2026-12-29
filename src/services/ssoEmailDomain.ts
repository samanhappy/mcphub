/**
 * Email-domain allowlist for Better Auth single sign-on. Kept free of Better
 * Auth imports so config resolution, request mapping and the settings API can
 * share one definition of "allowed".
 */

export const EMAIL_DOMAIN_NOT_ALLOWED_CODE = 'email_domain_not_allowed';
export const EMAIL_NOT_VERIFIED_CODE = 'email_not_verified';

export type SsoEmailRefusalCode =
  | typeof EMAIL_DOMAIN_NOT_ALLOWED_CODE
  | typeof EMAIL_NOT_VERIFIED_CODE;

export interface EmailDomainList {
  domains: string[];
  invalid: string[];
}

export interface SsoEmailIdentity {
  email?: string | null;
  emailVerified?: boolean | null;
}

export const normalizeEmailDomain = (value: string): string =>
  value.trim().toLowerCase().replace(/^@/, '');

// One DNS label: letters (any script), digits and inner hyphens, at most 63 long.
const DOMAIN_LABEL = /^(?!-)[\p{L}\p{N}-]{1,63}(?<!-)$/u;

// A host name with at least two labels. Wildcards, schemes, ports, paths and a
// trailing dot are refused because no email domain could ever equal them.
const isValidDomain = (domain: string): boolean => {
  const labels = domain.split('.');
  return labels.length >= 2 && labels.every((label) => DOMAIN_LABEL.test(label));
};

/**
 * Parses a list of bare domains (`example.com`) from an array or a
 * comma-separated string. Entries are lowercased, trimmed and stripped of one
 * leading `@`; anything that still is not a plain host name is returned in
 * `invalid` so callers can reject it instead of silently widening access.
 */
export const parseEmailDomainList = (value: unknown): EmailDomainList => {
  const entries: unknown[] = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const domains: string[] = [];
  const invalid: string[] = [];

  for (const entry of entries) {
    if (typeof entry !== 'string') {
      invalid.push(String(entry));
      continue;
    }
    const domain = normalizeEmailDomain(entry);
    if (!domain) {
      // A lone `@` is a mistake, not an empty slot: report it so it cannot
      // silently empty the list and turn the restriction off.
      if (entry.trim()) invalid.push(entry.trim());
      continue;
    }
    if (!isValidDomain(domain)) {
      invalid.push(entry.trim());
      continue;
    }
    if (!domains.includes(domain)) domains.push(domain);
  }

  return { domains, invalid };
};

export const getEmailDomain = (email: unknown): string | null => {
  if (typeof email !== 'string') return null;
  const at = email.lastIndexOf('@');
  if (at < 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain || null;
};

/**
 * Why the identity may not sign in, or null when it may: the list is empty
 * (feature off), or the email is provider-verified and its domain is listed
 * exactly (subdomains are not implied). A domain outside the list wins over an
 * unverified email, so the login page only asks for verification when that
 * would actually let the user in.
 */
export const getSsoEmailRefusal = (
  identity: SsoEmailIdentity | null | undefined,
  allowedDomains: readonly string[] | undefined,
): SsoEmailRefusalCode | null => {
  if (!allowedDomains || allowedDomains.length === 0) return null;
  const domain = getEmailDomain(identity?.email);
  if (domain === null || !allowedDomains.includes(domain)) return EMAIL_DOMAIN_NOT_ALLOWED_CODE;
  if (identity?.emailVerified !== true) return EMAIL_NOT_VERIFIED_CODE;
  return null;
};

export const isSsoEmailAllowed = (
  identity: SsoEmailIdentity | null | undefined,
  allowedDomains: readonly string[] | undefined,
): boolean => getSsoEmailRefusal(identity, allowedDomains) === null;
