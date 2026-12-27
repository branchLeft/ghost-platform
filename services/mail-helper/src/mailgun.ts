// The customer's own Mailgun. One POST, no queue, no retry, no redirect followed.
// 200 is the only answer that counts as accepted; everything else is sorted into permanent or temporary.

export const DEFAULT_MAILGUN_BASE = 'https://api.mailgun.net/';
const ALLOWED_HOSTS = new Set(['api.mailgun.net', 'api.eu.mailgun.net']);

/** https to one of the two Mailgun hosts, default port, no credentials, no path. Anything else is null. */
export function parseBaseUrl(raw: string | undefined | null): URL | null {
  if (raw === undefined || raw === null || raw === '') return new URL(DEFAULT_MAILGUN_BASE);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!ALLOWED_HOSTS.has(url.hostname)) return null;
  if (url.port !== '' || url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  return url;
}

export type MailgunOutcome =
  | { kind: 'accepted' }
  | { kind: 'permanent'; errorClass: string }
  | { kind: 'temporary'; errorClass: string };

export interface MailgunRequest {
  base: URL;
  domain: string;
  apiKey: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function sendViaMailgun(req: MailgunRequest): Promise<MailgunOutcome> {
  const doFetch = req.fetchImpl ?? fetch;
  const url = new URL(`/v3/${encodeURIComponent(req.domain)}/messages`, req.base);
  const form = new FormData();
  form.set('from', req.from);
  form.set('to', req.to);
  form.set('subject', req.subject);
  form.set('text', req.text);
  if (req.html !== undefined) form.set('html', req.html);
  if (req.replyTo !== undefined) form.set('h:Reply-To', req.replyTo);

  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`api:${req.apiKey}`).toString('base64')}` },
      body: form,
      redirect: 'manual',
      signal: req.signal,
    });
  } catch (err) {
    if (req.signal.aborted || (err as { name?: string }).name === 'AbortError') {
      return { kind: 'temporary', errorClass: 'timeout' };
    }
    return { kind: 'temporary', errorClass: 'network' };
  }
  // The body is never read: its text can carry the caller's data and must not reach a log.
  await res.body?.cancel().catch(() => undefined);

  const status = res.status;
  if (status === 200) return { kind: 'accepted' };
  if (status >= 300 && status < 400) return { kind: 'permanent', errorClass: 'redirect' };
  if (status === 401 || status === 403) return { kind: 'permanent', errorClass: 'key_rejected' };
  if (status === 404) return { kind: 'permanent', errorClass: 'domain_not_found' };
  if (status === 429) return { kind: 'temporary', errorClass: 'rate_limited' };
  if (status >= 500) return { kind: 'temporary', errorClass: 'mailgun_server' };
  return { kind: 'permanent', errorClass: 'unexpected_answer' };
}
