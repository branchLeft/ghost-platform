import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PROMO } from './promotionWorld.js';

/**
 * The tenant host's import verbs as the real program answered them: recorded by shared-infra#1686 at 627198ad
 * (`ansible/roles/tenant_entry/tests/unit/transcripts/import_verbs.json`), copied here byte for byte.
 * The stand-in host in this suite answers only from it: a call, a payload shape or a reply the transcript does
 * not hold fails the test, so no seam can drift from the program without a test saying so.
 */
export const TRANSCRIPT_SHA256 = '3181c4fccb09a87673a31c4e7cef6e5386250a879b02da0db58ba2d53c7c0d84';

interface Step {
  readonly argv: string;
  readonly exit: number;
  readonly stderr: string;
  readonly stdin: string | null;
  readonly stdout: string;
  readonly step: string;
}

const bytes = readFileSync(new URL('./transcripts/import_verbs.json', import.meta.url));
if (createHash('sha256').update(bytes).digest('hex') !== TRANSCRIPT_SHA256) {
  throw new Error(
    'the host transcript is not the recorded one (sha256 differs); copy it byte for byte'
  );
}
const document = JSON.parse(bytes.toString('utf8')) as {
  scenarios: Record<string, Array<Partial<Step>>>;
};
const STEPS: readonly Step[] = Object.values(document.scenarios)
  .flat()
  .filter((s): s is Step => typeof s.argv === 'string');

const TRANSCRIPT_PROMOTION = 'promo-1';
const KEY = /age1[a-z0-9]+/g;

/** The keys of the document a call carried: a payload's, or a stream's header line. */
function keysOf(stdin: string | null): string[] {
  if (stdin === null || stdin === '') return [];
  const first = stdin.split('\n')[0] as string;
  return Object.keys(JSON.parse(first) as Record<string, unknown>).sort();
}

const normalise = (text: string): string =>
  text.replaceAll(PROMO, TRANSCRIPT_PROMOTION).replace(KEY, 'age1KEY');

/** What the stand-in injects to break a call or its reply; no host answer, so none is in the transcript. */
// The two refusals of `import-reset` that need a person (shared-infra#1686): the transcript holds neither yet.
const INJECTED = [
  /^failed: /,
  /^garbled\n$/,
  /^refused: stream-sha256\n$/,
  /^refused: reset-(site-changed|unfinished)\n$/,
];

export interface Replied {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The transcript's reply to a call: the verb, the shape of its document, and the answer the stand-in decided on
 * must match one recorded step; the recorded reply is what is returned (with the promotion id put back).
 */
export function answerFromTranscript(
  verb: string,
  documentKeys: readonly string[],
  decided: Replied
): Replied {
  if (INJECTED.some((p) => p.test(decided.stderr) || p.test(decided.stdout))) return decided;
  const wanted = [...documentKeys].sort();
  const candidates = STEPS.filter(
    (s) =>
      s.argv.split(' ')[0] === verb && JSON.stringify(keysOf(s.stdin)) === JSON.stringify(wanted)
  );
  const hit =
    candidates.find(
      (s) =>
        s.exit === decided.code &&
        s.stdout.replaceAll(TRANSCRIPT_PROMOTION, PROMO) === decided.stdout &&
        s.stderr === decided.stderr
    ) ??
    candidates.find(
      (s) =>
        s.exit === decided.code &&
        normalise(s.stdout) === normalise(decided.stdout) &&
        s.stderr === decided.stderr
    );
  if (hit === undefined) {
    throw new Error(
      `not in the host transcript: ${verb} with [${wanted.join(',')}] answered ${String(decided.code)} ${JSON.stringify(decided.stdout)} ${JSON.stringify(decided.stderr)}`
    );
  }
  return {
    code: hit.exit,
    stdout: hit.stdout.replaceAll(TRANSCRIPT_PROMOTION, PROMO),
    stderr: hit.stderr,
  };
}

/** The keys of a call's document, for the stand-in. */
export const documentKeys = (
  payload: Readonly<Record<string, unknown>> | undefined,
  header?: string
): string[] =>
  header !== undefined ? keysOf(header) : payload === undefined ? [] : Object.keys(payload).sort();
