// The raw message's shape, before any body is read: which headers, and which MIME parts.
// Before a key only a message that Ghost itself would send can pass: one From, To, Subject, Date and Message-ID
// (plus the MIME headers), no Cc, Bcc or Reply-To, and at most one text part and one HTML part, with no attachment.

export type StructureVerdict =
  { ok: true; hasTextPart: boolean } | { ok: false; reason: 'structure_refused' };

const ALLOWED_HEADERS = new Set([
  'from',
  'to',
  'subject',
  'date',
  'message-id',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
]);

const SINGLE_HEADERS = new Set(['from', 'to', 'subject', 'date', 'message-id']);

const REFUSE: StructureVerdict = { ok: false, reason: 'structure_refused' };

/** Splits a block of text at its first blank line. Returns the head and the rest, or null if there is no blank line. */
function splitHead(block: string): { head: string; body: string } | null {
  const i = block.indexOf('\n\n');
  if (i < 0) return null;
  return { head: block.slice(0, i), body: block.slice(i + 2) };
}

/** Unfolded header lines, lower-case names with their values. */
function headerList(head: string): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (const line of head.split('\n')) {
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const last = out[out.length - 1];
      if (last === undefined) return [];
      last.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) return [];
    out.push({
      name: line.slice(0, colon).trim().toLowerCase(),
      value: line.slice(colon + 1).trim(),
    });
  }
  return out;
}

function mediaType(value: string): string {
  return (value.split(';')[0] ?? '').trim().toLowerCase();
}

function boundaryOf(value: string): string | null {
  const m = /;\s*boundary\s*=\s*(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(value);
  return m === null ? null : (m[1] ?? m[2] ?? null);
}

/** One address in a From or To value: exactly one `@`, no list separator. */
function oneAddress(value: string): boolean {
  return value.split('@').length === 2 && !value.includes(',') && !value.includes(';');
}

export function checkStructure(raw: Buffer): StructureVerdict {
  const text = raw.toString('latin1').replace(/\r\n/g, '\n');
  const split = splitHead(text);
  if (split === null) return REFUSE;
  const headers = headerList(split.head);
  if (headers.length === 0) return REFUSE;

  const seen = new Map<string, number>();
  for (const h of headers) {
    if (!ALLOWED_HEADERS.has(h.name)) return REFUSE;
    const count = (seen.get(h.name) ?? 0) + 1;
    seen.set(h.name, count);
    if (SINGLE_HEADERS.has(h.name) && count > 1) return REFUSE;
  }
  for (const name of SINGLE_HEADERS) if (!seen.has(name)) return REFUSE;

  const from = headers.find((h) => h.name === 'from')!;
  const to = headers.find((h) => h.name === 'to')!;
  if (!oneAddress(from.value) || !oneAddress(to.value)) return REFUSE;

  const contentType = headers.find((h) => h.name === 'content-type');
  if (contentType === undefined) return REFUSE;
  const type = mediaType(contentType.value);

  if (type === 'text/html' || type === 'text/plain')
    return { ok: true, hasTextPart: type === 'text/plain' };
  if (type !== 'multipart/alternative') return REFUSE;

  const boundary = boundaryOf(contentType.value);
  if (boundary === null) return REFUSE;
  const delimiter = `--${boundary}`;
  const closing = `${delimiter}--`;
  const close = split.body.indexOf(closing);
  if (close < 0) return REFUSE;
  const inside = split.body.slice(0, close);
  const pieces = inside.split(`${delimiter}\n`);
  // pieces[0] is the preamble before the first delimiter; it must be empty or whitespace.
  if (pieces[0]!.trim() !== '') return REFUSE;
  const parts = pieces.slice(1).map((p) => p.replace(/\n$/, ''));
  if (parts.length < 1 || parts.length > 2) return REFUSE;

  const kinds = new Set<string>();
  for (const part of parts) {
    const pieceSplit = splitHead(part);
    if (pieceSplit === null) return REFUSE;
    const partHeaders = headerList(pieceSplit.head);
    if (partHeaders.length === 0) return REFUSE;
    if (partHeaders.some((h) => h.name === 'content-disposition')) return REFUSE;
    const partType = partHeaders.find((h) => h.name === 'content-type');
    if (partType === undefined) return REFUSE;
    const t = mediaType(partType.value);
    if (t !== 'text/plain' && t !== 'text/html') return REFUSE;
    if (kinds.has(t)) return REFUSE;
    kinds.add(t);
    if (
      partHeaders.some((h) => h.name !== 'content-type' && h.name !== 'content-transfer-encoding')
    )
      return REFUSE;
  }
  return { ok: true, hasTextPart: kinds.has('text/plain') };
}
