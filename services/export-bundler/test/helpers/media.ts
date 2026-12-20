import { Readable } from 'node:stream';
import type { MediaFile } from '../../src/promotionUpload.js';

/** A carried media file held in memory, as the upload reads it: a size and a stream. */
export function mediaFile(rel: string, data: Uint8Array): MediaFile {
  return { rel, size: data.length, open: () => Readable.from([Buffer.from(data)]) };
}

export async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
