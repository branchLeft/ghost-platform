/**
 * The upload half of a promotion: every media file a demo's exported content
 * references goes once through the tenant's own Ghost upload routes (images to
 * the images route, everything else to the files route), so each one passes
 * the tenant's scanner. The answers come back as an UploadMap, the shape
 * `rewriteExport` takes.
 *
 * Restart: the caller passes in the answers a previous run recorded. A file
 * already recorded whose address still answers is skipped; anything else is
 * uploaded. The caller keeps the returned map as its record between runs.
 *
 * Pure with respect to I/O: the uploader and the address check are injected,
 * and nothing here reads or writes a file (a file's bytes are only streamed by the uploader).
 */

import type { Readable } from 'node:stream';
import type { UploadMap } from './promotionRewrite.js';

export type UploadRoute = 'images' | 'media' | 'files';

/** One carried media file: its path under the demo's content folder, e.g. `images/2026/11/hero.jpg`. */
export interface MediaFile {
  readonly rel: string;
  readonly size: number;
  /** A fresh stream of the file's bytes; a large file is read as it is sent, never held whole. */
  open(): Readable;
}

export interface UploadRequest {
  readonly route: UploadRoute;
  readonly rel: string;
  readonly filename: string;
  readonly size: number;
  open(): Readable;
}

export type UploadAnswer =
  | { readonly ok: true; readonly url: string }
  | {
      readonly ok: false;
      readonly status: number;
      readonly detail: string;
      /** True when the tenant's scanner refused the file: the run stops. */
      readonly refusedByScanner: boolean;
    };

export type Uploader = (request: UploadRequest) => Promise<UploadAnswer>;

/** True when the address serves a file now. */
export type AnswersAt = (url: string) => Promise<boolean>;

export interface PromotionUploadOptions {
  /** Media paths the exported content references, from `referencedMedia()` in mediaTree.ts. */
  readonly referenced: readonly string[];
  /** The carried files of the demo, from the media tree read. */
  readonly files: readonly MediaFile[];
  /** The answers a previous run recorded (empty on the first run). */
  readonly recorded: UploadMap;
  readonly uploader: Uploader;
  readonly answersAt: AnswersAt;
}

export interface FailedUpload {
  readonly rel: string;
  readonly reason: string;
}

export interface PromotionUploadResult {
  /** Every answer now known: the recorded ones kept, plus the new ones. */
  readonly uploads: UploadMap;
  /** Referenced files that did not get an answer. Not silent: the caller decides. */
  readonly failed: readonly FailedUpload[];
  /** Files uploaded by this run. */
  readonly uploaded: number;
  /** Files already answering at their recorded address, not uploaded again. */
  readonly skipped: number;
  /** Carried files no content references: counted, never uploaded. */
  readonly unreferenced: number;
}

/**
 * The scanner refused a file. The run stops at once. `uploads` holds the
 * answers gathered before the refusal, so the caller can record them.
 */
export class ScannerRefusedError extends Error {
  readonly rel: string;
  readonly status: number;
  readonly detail: string;
  readonly uploads: UploadMap;

  constructor(rel: string, status: number, detail: string, uploads: UploadMap) {
    super(`refused by the scanner: ${JSON.stringify(rel)} answered ${String(status)}: ${detail}`);
    this.name = 'ScannerRefusedError';
    this.rel = rel;
    this.status = status;
    this.detail = detail;
    this.uploads = uploads;
  }
}

/** Images to the images route, video and audio to the media route, every other file to the files route. */
function routeOf(rel: string): UploadRoute {
  if (rel.startsWith('images/')) return 'images';
  if (rel.startsWith('media/')) return 'media';
  return 'files';
}

function filenameOf(rel: string): string {
  return rel.slice(rel.lastIndexOf('/') + 1);
}

export async function uploadPromotionMedia(
  options: PromotionUploadOptions
): Promise<PromotionUploadResult> {
  const referenced = new Set(options.referenced);
  const byRel = new Map(options.files.map((file) => [file.rel, file]));
  const uploads = new Map<string, string>(options.recorded);
  const failed: FailedUpload[] = [];
  let uploaded = 0;
  let skipped = 0;

  for (const rel of [...referenced].sort()) {
    const recordedUrl = uploads.get(rel);
    if (recordedUrl !== undefined && (await options.answersAt(recordedUrl))) {
      skipped += 1;
      continue;
    }
    const file = byRel.get(rel);
    if (file === undefined) {
      failed.push({ rel, reason: 'referenced by the export but not in the carried media' });
      continue;
    }
    const answer = await options.uploader({
      route: routeOf(rel),
      rel,
      filename: filenameOf(rel),
      size: file.size,
      open: file.open,
    });
    if (answer.ok === false) {
      if (answer.refusedByScanner) {
        throw new ScannerRefusedError(rel, answer.status, answer.detail, new Map(uploads));
      }
      failed.push({ rel, reason: `upload answered ${String(answer.status)}: ${answer.detail}` });
      continue;
    }
    uploads.set(rel, answer.url);
    uploaded += 1;
  }

  const unreferenced = options.files.filter((file) => !referenced.has(file.rel)).length;
  return { uploads, failed, uploaded, skipped, unreferenced };
}
