// The only thing this service writes about a message: a verdict, an error class and the mode it ran in.
// No address, subject, code, key, domain or Mailgun answer ever reaches this type.

export type Verdict = 'forwarded' | 'sent' | 'refused' | 'deferred';

export interface VerdictLine {
  verdict: Verdict;
  class?: string;
  mode?: 'spool' | 'mailgun';
}

export function consoleLog(line: VerdictLine): void {
  process.stdout.write(
    `${JSON.stringify({ ts: new Date().toISOString(), component: 'mail-helper', ...line })}\n`
  );
}
