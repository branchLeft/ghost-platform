/**
 * Reads an RFC 3464 delivery status notification into the one fact the
 * spool needs: what the receiving MTA finally did with one message.
 * A report is read as MIME (`mimeParts.ts`): the top headers, the
 * multipart/report boundary, and each part's own headers and body, decoded
 * by its Content-Transfer-Encoding. The original Message-ID is read from the
 * decoded original's top headers only. A bare notification without a MIME
 * wrapper is read as before. A DSN that does not carry the fields is "no
 * outcome", never a guess, and no input makes this throw.
 * See ../README.md#outcomes-carried-back-to-the-spool.
 */
import { normaliseRecipient } from './outcomeId.js';
import {
  BOUNDARY,
  type ContentType,
  type Headers,
  parseContentType,
  parseHeaders,
  splitBlock,
  splitMultipart,
  values,
} from './mimeParts.js';

export interface ParsedDsn {
  /** The Message-ID of the original message, from the returned headers. */
  originalMessageId: string;
  /**
   * Every recipient address the report names for that message (Original- and
   * Final-Recipient), lower-cased. The Message-ID's MAC must verify for one.
   */
  recipients: string[];
  action: string;
  status: string;
  diagnostic: string | null;
}

export interface MtaOutcome {
  outcome: 'delivered' | 'failed';
  severity?: 'permanent' | 'temporary';
  code?: number;
  message?: string;
}

/** The most a notification is read to be, the same cap the mailbox applies to a file. */
const MAX_DSN_BYTES = 1024 * 1024;
const MAX_HEADERS = 200;
const MAX_PARTS = 6;
/** The part types that quote the original message: its top headers carry the Message-ID. */
const ORIGINAL_TYPES = new Set(['message/rfc822', 'message/rfc822-headers', 'text/rfc822-headers']);

interface Part {
  type: string;
  body: string;
}

function unfold(block: string): Map<string, string> {
  const fields = new Map<string, string>();
  let current: string | null = null;
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current !== null) {
      fields.set(current, `${fields.get(current) ?? ''} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      current = line.slice(0, colon).trim().toLowerCase();
      fields.set(current, line.slice(colon + 1).trim());
    }
  }
  return fields;
}

/** The address of a `type; address` recipient field, lower-cased, or null if it is not an rfc822 one. */
function recipientAddress(field: string | undefined): string | null {
  const match = field === undefined ? null : /^rfc822\s*;\s*(\S+)$/i.exec(field.trim());
  return match ? normaliseRecipient(match[1]!) : null;
}

/** The action, status, diagnostic and recipients of the delivery-status body, or null without an Action and a Status. */
function readStatus(body: string): Omit<ParsedDsn, 'originalMessageId'> | null {
  // First group is per-message, the rest per-recipient. Ours are always
  // single-recipient submissions, so the first group naming an Action wins.
  let action: string | undefined;
  let status: string | undefined;
  let diagnostic: string | null = null;
  const recipients: string[] = [];
  for (const group of body.split(/\r?\n\r?\n/)) {
    const fields = unfold(group);
    const a = fields.get('action');
    if (a !== undefined) {
      action = a.toLowerCase().split(/\s/)[0];
      status = fields.get('status');
      diagnostic = fields.get('diagnostic-code') ?? null;
      for (const name of ['original-recipient', 'final-recipient']) {
        const address = recipientAddress(fields.get(name));
        if (address !== null) {
          recipients.push(address);
        }
      }
      break;
    }
  }
  if (action === undefined || status === undefined) {
    return null;
  }
  return { recipients, action, status, diagnostic };
}

/** The one Message-ID in the top headers of a quoted original, or null. Its body is never read. */
function readOriginalMessageId(part: string): string | null {
  const headers = parseHeaders(splitBlock(part).head, MAX_HEADERS);
  if (!headers) {
    return null;
  }
  const ids = values(headers, 'message-id');
  if (ids.length !== 1) {
    return null;
  }
  return /^<[^\s<>]+>$/.test(ids[0]!) ? ids[0]! : null;
}

const hexValue = (byte: number | undefined): number | null => {
  if (byte === undefined) {
    return null;
  }
  const c = String.fromCharCode(byte);
  return /[0-9A-Fa-f]/.test(c) ? Number.parseInt(c, 16) : null;
};

/** Quoted-printable to text, or null on an `=` that is neither a hex escape nor a soft line break, or a body that ends in one. */
function decodeQuotedPrintable(text: string): string | null {
  const bytes = Buffer.from(text, 'utf8');
  const isBlank = (b: number | undefined): boolean => b === 0x20 || b === 0x09;
  const out: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const c = bytes[i]!;
    if (isBlank(c)) {
      // Whitespace at the end of a line is not part of the text.
      let j = i;
      while (j < bytes.length && isBlank(bytes[j])) {
        j += 1;
      }
      if (j === bytes.length || bytes[j] === 0x0a) {
        i = j;
        continue;
      }
      out.push(c);
      i += 1;
    } else if (c === 0x3d) {
      let j = i + 1;
      while (j < bytes.length && isBlank(bytes[j])) {
        j += 1;
      }
      if (j === bytes.length) {
        return null;
      }
      if (bytes[j] === 0x0a) {
        i = j + 1;
        continue;
      }
      const hi = hexValue(bytes[i + 1]);
      const lo = hexValue(bytes[i + 2]);
      if (hi === null || lo === null) {
        return null;
      }
      out.push(hi * 16 + lo);
      i += 3;
    } else {
      out.push(c);
      i += 1;
    }
  }
  return Buffer.from(out).toString('utf8');
}

/** Base64 to text, or null if the body is not well-formed base64 once its line breaks are removed. */
function decodeBase64(text: string): string | null {
  const compact = text.replace(/[ \t\n]+/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    return null;
  }
  return Buffer.from(compact, 'base64').toString('utf8');
}

function decodeBody(body: string, encoding: string): string | null {
  switch (encoding) {
    case '7bit':
    case '8bit':
    case 'binary':
      return body;
    case 'quoted-printable':
      return decodeQuotedPrintable(body);
    case 'base64':
      return decodeBase64(body);
    default:
      return null;
  }
}

/** One MIME part with its body decoded. Null on a repeated or unreadable Content-Type or encoding. */
function readPart(text: string): Part | null {
  const { head, body } = splitBlock(text);
  const headers: Headers | null = parseHeaders(head, MAX_HEADERS);
  if (!headers) {
    return null;
  }
  const types = values(headers, 'content-type');
  const ct: ContentType | null =
    types.length > 1
      ? null
      : types.length === 1
        ? parseContentType(types[0]!)
        : { type: 'text/plain', params: new Map<string, string>() };
  if (!ct) {
    return null;
  }
  const encodings = values(headers, 'content-transfer-encoding');
  if (encodings.length > 1) {
    return null;
  }
  const decoded = decodeBody(body, (encodings[0] ?? '7bit').trim().toLowerCase());
  return decoded === null ? null : { type: ct.type, body: decoded };
}

function parseMime(body: string, ct: ContentType): ParsedDsn | null {
  if (ct.params.get('report-type')?.toLowerCase() !== 'delivery-status') {
    return null;
  }
  const boundary = ct.params.get('boundary');
  if (boundary === undefined || !BOUNDARY.test(boundary) || boundary.endsWith(' ')) {
    return null;
  }
  const rawParts = splitMultipart(body, boundary, MAX_PARTS);
  if (!rawParts) {
    return null;
  }
  const parts: Part[] = [];
  for (const rawPart of rawParts) {
    const part = readPart(rawPart);
    if (!part) {
      return null;
    }
    parts.push(part);
  }
  const statuses = parts.filter((p) => p.type === 'message/delivery-status');
  const originals = parts.filter((p) => ORIGINAL_TYPES.has(p.type));
  if (statuses.length !== 1 || originals.length !== 1) {
    return null;
  }
  const status = readStatus(statuses[0]!.body);
  const originalMessageId = readOriginalMessageId(originals[0]!.body);
  if (!status || !originalMessageId) {
    return null;
  }
  return { originalMessageId, ...status };
}

/** A notification with no MIME wrapper: the delivery-status block and the Message-ID after its boundary, as it has always been read. */
function parseBare(text: string): ParsedDsn | null {
  const header =
    /^content-type:\s*message\/delivery-status[^\r\n]*\r?\n(?:[ \t][^\r\n]*\r?\n)*\r?\n/im.exec(
      text
    );
  if (!header) {
    return null;
  }
  const afterHeader = text.slice(header.index + header[0].length);
  const boundary = /^--/m.exec(afterHeader);
  const statusPart = boundary ? afterHeader.slice(0, boundary.index) : afterHeader;
  const rest = boundary ? afterHeader.slice(boundary.index) : '';
  const status = readStatus(statusPart);
  const idMatch = /^message-id:\s*(<[^>\r\n]+>)/im.exec(rest);
  if (!status || !idMatch) {
    return null;
  }
  return { originalMessageId: idMatch[1]!, ...status };
}

export function parseDsn(raw: string): ParsedDsn | null {
  if (raw.includes('\0') || Buffer.byteLength(raw) > MAX_DSN_BYTES) {
    return null;
  }
  const text = raw.replace(/\r\n/g, '\n');
  const top = splitBlock(text);
  const headers = parseHeaders(top.head, MAX_HEADERS);
  const types = headers ? values(headers, 'content-type') : [];
  const ct = types.length === 1 ? parseContentType(types[0]!) : null;
  if (ct?.type === 'multipart/report') {
    return parseMime(top.body, ct);
  }
  return parseBare(text);
}

/**
 * What a DSN means for the spool. `relayed` and `expanded` hand the message
 * to a system that will not report back: they are NOT delivery and yield
 * no outcome. 'delivered' needs a 2.x.x status and a permanent failure a
 * 5.x.x one, so a malformed report can neither mark a message delivered nor
 * suppress an address.
 */
export function toOutcome(dsn: ParsedDsn): MtaOutcome | null {
  const smtpCode = dsn.diagnostic ? /\b([2-5][0-9]{2})\b/.exec(dsn.diagnostic)?.[1] : undefined;
  const message = (dsn.diagnostic ?? dsn.status).slice(0, 500);
  const code = smtpCode ? Number(smtpCode) : undefined;
  const base = { ...(code !== undefined ? { code } : {}), message };

  if (dsn.action === 'delivered') {
    return /^2\./.test(dsn.status) ? { outcome: 'delivered' } : null;
  }
  if (dsn.action === 'failed') {
    // Permanent only on an explicit 5.x.x: a malformed status must never be
    // able to suppress an address. 4.x.x is a failure that may still resolve.
    if (/^5\./.test(dsn.status)) {
      return { outcome: 'failed', severity: 'permanent', ...base };
    }
    return /^4\./.test(dsn.status) ? { outcome: 'failed', severity: 'temporary', ...base } : null;
  }
  if (dsn.action === 'delayed') {
    return { outcome: 'failed', severity: 'temporary', ...base };
  }
  return null;
}
