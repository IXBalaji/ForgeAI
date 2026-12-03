/** Recipient-list helpers for the Settings page (pure). */

// Deliberately simple: one "@", no spaces, a dot in the domain. Matches the charset the settings API accepts.
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export function isValidEmail(value: string): boolean {
  return EMAIL_RE.test(value.trim());
}

/** "a@x.com, b@x.com" → ["a@x.com", "b@x.com"] */
export function parseEmails(raw: string): string[] {
  return raw.split(",").map((e) => e.trim()).filter(Boolean);
}

export function joinEmails(emails: string[]): string {
  return emails.join(", ");
}

/**
 * Adds the addresses typed/pasted in `input` (separated by comma, semicolon,
 * space or newline) to `list`. Returns the new list and any rejected entries.
 */
export function addEmails(list: string[], input: string): { next: string[]; invalid: string[] } {
  const next = [...list];
  const invalid: string[] = [];
  for (const part of input.split(/[,;\s]+/).map((p) => p.trim()).filter(Boolean)) {
    if (!isValidEmail(part)) invalid.push(part);
    else if (!next.some((e) => e.toLowerCase() === part.toLowerCase())) next.push(part);
  }
  return { next, invalid };
}
