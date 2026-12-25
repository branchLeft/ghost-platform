import { describe, expect, it } from 'vitest';
import { DEFAULT_MAILGUN_BASE, parseBaseUrl, sendViaMailgun } from '../src/mailgun.js';

type RequestInit = NonNullable<Parameters<typeof fetch>[1]>;

const base = parseBaseUrl('https://api.mailgun.net')!;

function request(fetchImpl: typeof fetch, budgetMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  return sendViaMailgun({
    base,
    domain: 'mg.example.test',
    apiKey: 'key-TEST-ONLY',
    from: '"Caller Person" <noreply@mg.example.test>',
    to: 'reader@example.test',
    replyTo: 'caller.private@example.test',
    subject: 'Hi',
    text: 'Body',
    html: '<p>Body</p>',
    signal: controller.signal,
    fetchImpl,
  }).finally(() => clearTimeout(timer));
}

function answer(status: number, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(status === 204 ? null : '{}', { status, headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('sendViaMailgun', () => {
  it('posts to the domain messages endpoint and reports accepted on 200', async () => {
    const { fetchImpl, calls } = answer(200);
    const outcome = await request(fetchImpl);
    expect(outcome).toEqual({ kind: 'accepted' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.mailgun.net/v3/mg.example.test/messages');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.redirect).toBe('manual');
    const auth = new Headers(calls[0]!.init.headers).get('authorization');
    expect(auth).toBe(`Basic ${Buffer.from('api:key-TEST-ONLY').toString('base64')}`);
    const form = calls[0]!.init.body as FormData;
    expect(form.get('from')).toBe('"Caller Person" <noreply@mg.example.test>');
    expect(form.get('h:Reply-To')).toBe('caller.private@example.test');
  });

  it('reports a permanent key_rejected on 401 and 403', async () => {
    for (const status of [401, 403]) {
      const { fetchImpl } = answer(status);
      expect(await request(fetchImpl)).toEqual({ kind: 'permanent', errorClass: 'key_rejected' });
    }
  });

  it('reports a temporary mailgun_server on 503', async () => {
    const { fetchImpl } = answer(503);
    expect(await request(fetchImpl)).toEqual({ kind: 'temporary', errorClass: 'mailgun_server' });
  });

  it('reports a temporary timeout when Mailgun stays silent past the budget', async () => {
    const fetchImpl = ((_url: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError'))
        );
      })) as unknown as typeof fetch;
    expect(await request(fetchImpl, 50)).toEqual({ kind: 'temporary', errorClass: 'timeout' });
  });

  it('refuses a redirect permanently and never follows it', async () => {
    const { fetchImpl, calls } = answer(302, { location: 'https://evil.example.test/' });
    expect(await request(fetchImpl)).toEqual({ kind: 'permanent', errorClass: 'redirect' });
    expect(calls).toHaveLength(1);
  });
});

describe('parseBaseUrl: only https to the two Mailgun hosts', () => {
  it('defaults to the US host when the setting is empty', () => {
    expect(parseBaseUrl(undefined)?.href).toBe(DEFAULT_MAILGUN_BASE);
    expect(parseBaseUrl('')?.href).toBe(DEFAULT_MAILGUN_BASE);
  });

  it('accepts the EU host', () => {
    expect(parseBaseUrl('https://api.eu.mailgun.net/')?.hostname).toBe('api.eu.mailgun.net');
  });

  it.each([
    'http://api.mailgun.net',
    'https://evil.example.test',
    'https://api.mailgun.net.evil.example.test',
    'https://api.mailgun.net:8443',
    'https://user@api.mailgun.net',
    'https://api.mailgun.net/v3/',
    'not a url',
  ])('refuses %s', (raw) => {
    expect(parseBaseUrl(raw)).toBeNull();
  });
});
