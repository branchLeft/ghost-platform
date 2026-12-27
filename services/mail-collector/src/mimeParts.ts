/**
 * MIME reading shared by the mail collector's report readers (`dsn.ts`,
 * `arf/arfReader.ts`): header blocks, Content-Type, and splitting a multipart
 * body. Pure and bounded: every function returns null on anything it cannot
 * read exactly, and no loop runs past the input it was given.
 */

export type Headers = Array<[string, string]>;

export interface ContentType {
  type: string;
  params: Map<string, string>;
}

/** The boundary grammar of RFC 2046, without the trailing space. */
export const BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{1,70}$/;

/** Header lines to name/value pairs (names lower-cased, folds joined), or null on anything the grammar does not allow. */
export function parseHeaders(raw: string, maxHeaders: number): Headers | null {
  const out: Headers = [];
  // The newline before a delimiter belongs to the delimiter, not to the block.
  const block = raw.replace(/\n+$/, '');
  if (block === '') {
    return out;
  }
  for (const line of block.split('\n')) {
    if (/^[ \t]/.test(line)) {
      const last = out[out.length - 1];
      if (!last) {
        return null;
      }
      last[1] = `${last[1]} ${line.trim()}`;
      continue;
    }
    // The blanks are taken whole or not at all: giving them back one by one takes time squared when the line holds a character `.` does not match.
    const match = /^([!-9;-~]+):[ \t]*(?![ \t])(.*)$/.exec(line);
    if (!match) {
      return null;
    }
    out.push([match[1]!.toLowerCase(), match[2]!.trim()]);
    if (out.length > maxHeaders) {
      return null;
    }
  }
  return out;
}

/** Splits a part (or message) at its first blank line into its header block and its body. */
export function splitBlock(text: string): { head: string; body: string } {
  if (text.startsWith('\n')) {
    return { head: '', body: text.slice(1) };
  }
  const at = text.indexOf('\n\n');
  return at < 0 ? { head: text, body: '' } : { head: text.slice(0, at), body: text.slice(at + 2) };
}

/** Every value of one header name, in order. The name must already be lower-cased. */
export const values = (headers: Headers, name: string): string[] =>
  headers.filter(([n]) => n === name).map(([, v]) => v);

/** A Content-Type value: lower-cased type, parameters with quotes removed and names lower-cased. Null if malformed or a parameter repeats. */
export function parseContentType(value: string): ContentType | null {
  const pieces: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i]!;
    if (quoted && c === '\\') {
      current += value[i + 1] ?? '';
      i += 1;
    } else if (c === '"') {
      quoted = !quoted;
      current += c;
    } else if (c === ';' && !quoted) {
      pieces.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  if (quoted) {
    return null;
  }
  pieces.push(current);
  const type = pieces[0]!.trim().toLowerCase();
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)) {
    return null;
  }
  const params = new Map<string, string>();
  for (const piece of pieces.slice(1)) {
    const eq = piece.indexOf('=');
    if (eq < 0) {
      if (piece.trim() === '') {
        continue;
      }
      return null;
    }
    const key = piece.slice(0, eq).trim().toLowerCase();
    let val = piece.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (params.has(key)) {
      return null;
    }
    params.set(key, val);
  }
  return { type, params };
}

/** The parts between `--boundary` lines, up to `--boundary--`. Null if the closing delimiter is missing or there are more than `maxParts`. */
export function splitMultipart(body: string, boundary: string, maxParts: number): string[] | null {
  const open = `--${boundary}`;
  const close = `--${boundary}--`;
  const parts: string[][] = [];
  let current: string[] | null = null;
  for (const line of body.split('\n')) {
    const trimmed = line.trimEnd();
    if (trimmed === close) {
      if (current === null) {
        return null;
      }
      parts.push(current);
      return parts.map((p) => p.join('\n'));
    }
    if (trimmed === open) {
      if (current) {
        parts.push(current);
      }
      if (parts.length >= maxParts) {
        return null;
      }
      current = [];
    } else if (current) {
      current.push(line);
    }
  }
  return null;
}
