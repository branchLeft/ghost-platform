/**
 * The DKIM-Signature headers in a message's top header block, read after
 * unfolding. The proof uses it to count the signatures a message carries and
 * to name the domain each one is made for. Pure: it reads only its argument.
 */

export interface DkimSignatures {
  /** How many DKIM-Signature headers the top header block holds. */
  count: number;
  /** The d= tag of each signature in header order, or null where a signature has none. */
  domains: Array<string | null>;
}

const DOMAIN_TAG = /(?:^|;)\s*d\s*=\s*([^;\s]+)/i;

/** The top header block: everything before the first empty line. Lines that start with a space or tab continue the line above. */
function headerFields(message: string): string[] {
  const top = message.replace(/\r\n/g, '\n').split('\n\n')[0] ?? '';
  const fields: string[] = [];
  for (const line of top.split('\n')) {
    if (/^[ \t]/.test(line) && fields.length > 0) {
      const last = fields.pop() ?? '';
      fields.push(last + line);
    } else {
      fields.push(line);
    }
  }
  return fields;
}

export function dkimSignatures(message: string): DkimSignatures {
  const domains: Array<string | null> = [];
  for (const field of headerFields(message)) {
    const colon = field.indexOf(':');
    if (colon <= 0 || field.slice(0, colon).trim().toLowerCase() !== 'dkim-signature') {
      continue;
    }
    domains.push(DOMAIN_TAG.exec(field.slice(colon + 1))?.[1] ?? null);
  }
  return { count: domains.length, domains };
}
