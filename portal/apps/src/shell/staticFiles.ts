import { readFileSync } from 'node:fs';

/**
 * The static files both portal applications serve: one fixed table of URL paths,
 * each mapped to a file under `static/` beside the applications. Every file is
 * read once, when this module loads, so a missing file stops the process at
 * start-up rather than on the first request, and a request never names a file:
 * it can only select one of the paths listed here.
 */

export interface StaticFile {
  readonly type: string;
  readonly body: Buffer;
}

const STATIC_DIRECTORY = new URL('../../static/', import.meta.url);

const TABLE: Readonly<Record<string, { readonly file: string; readonly type: string }>> = {
  '/shell.css': { file: 'shell.css', type: 'text/css; charset=utf-8' },
  '/wordmark.svg': { file: 'wordmark.svg', type: 'image/svg+xml' },
  '/fonts/jost.woff2': { file: 'fonts/jost.woff2', type: 'font/woff2' },
  '/fonts/courier-prime.woff2': { file: 'fonts/courier-prime.woff2', type: 'font/woff2' },
};

const FILES: ReadonlyMap<string, StaticFile> = new Map(
  Object.entries(TABLE).map(
    ([path, { file, type }]) =>
      [path, { type, body: readFileSync(new URL(file, STATIC_DIRECTORY)) }] as const
  )
);

/** Every path the table serves with its file, in the table's order. */
export const STATIC_FILES: readonly (readonly [string, StaticFile])[] = [...FILES];

/** The file a path names, or undefined when the table does not list the path. */
export function staticFile(path: string): StaticFile | undefined {
  return FILES.get(path);
}
