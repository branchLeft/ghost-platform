import { open, type FileHandle } from 'node:fs/promises';

/**
 * Read-only access to one body by offset. A picture is judged through this,
 * never as one whole buffer, so a large upload costs a window of memory and
 * not its size.
 */
export interface ByteSource {
  readonly size: number;
  /** Up to `length` bytes from `offset`; shorter only at the end, and empty past it. */
  read(offset: number, length: number): Promise<Buffer>;
}

/** The read window: a cached block for the small reads a structure walk makes. */
const WINDOW_BYTES = 64 * 1024;

export function memorySource(bytes: Buffer): ByteSource {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)),
  };
}

async function readFully(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const out = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await handle.read(out, got, length - got, offset + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return out.subarray(0, got);
}

/**
 * A source over a spool file of known size, with its own handle. The caller
 * closes it when the judgement ends, on every path.
 */
export async function fileSource(
  path: string,
  size: number
): Promise<{ readonly source: ByteSource; close(): Promise<void> }> {
  const handle = await open(path, 'r');
  let windowStart = 0;
  let window: Buffer = Buffer.alloc(0);
  const source: ByteSource = {
    size,
    read: async (offset, length) => {
      const end = Math.min(size, offset + length);
      if (offset >= end) return Buffer.alloc(0);
      if (end - offset > WINDOW_BYTES) return readFully(handle, offset, end - offset);
      const inWindow = offset >= windowStart && end <= windowStart + window.length;
      if (!inWindow) {
        windowStart = offset;
        window = await readFully(handle, offset, Math.min(WINDOW_BYTES, size - offset));
      }
      const from = offset - windowStart;
      return window.subarray(from, Math.min(end - windowStart, window.length));
    },
  };
  return { source, close: () => handle.close() };
}
