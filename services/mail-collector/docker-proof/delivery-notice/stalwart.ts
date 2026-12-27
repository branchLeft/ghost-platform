/**
 * Stalwart's management API (JMAP over HTTP on port 8080), with the object
 * names and call shapes the platform's own provisioning scripts use on v0.16.
 */

export interface Login {
  user: string;
  secret: string;
}

// The JMAP responses are loosely typed: each caller reads the few fields it needs.
export type Args = Record<string, any>;
export type Call = [string, Args, string];

const REJECTION_KEYS = ['notCreated', 'notUpdated', 'notDestroyed'];

export async function jmap(url: string, login: Login, calls: Call[]): Promise<Args[]> {
  const response = await fetch(`${url}/jmap`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${login.user}:${login.secret}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ using: ['urn:ietf:params:jmap:core'], methodCalls: calls }),
  });
  if (!response.ok) {
    throw new Error(`the management API answered HTTP ${response.status}`);
  }
  const body = (await response.json()) as { methodResponses: Array<[string, Args, string]> };
  return body.methodResponses.map(([name, args, callId]) => {
    if (name === 'error') {
      throw new Error(`${callId}: JMAP method error: ${JSON.stringify(args)}`);
    }
    for (const key of REJECTION_KEYS) {
      if (args[key] !== undefined && Object.keys(args[key]).length > 0) {
        throw new Error(`${callId}: ${key}: ${JSON.stringify(args[key])}`);
      }
    }
    return args;
  });
}

/** Polls until the API answers a read. Stalwart takes a few seconds to start. */
export async function waitForApi(
  url: string,
  login: Login,
  method: string,
  args: Args
): Promise<void> {
  const deadline = Date.now() + 90_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      await jmap(url, login, [[method, args, '0']]);
      return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  throw new Error(`the management API did not answer in 90 s: ${last}`);
}

/** Finishes the setup wizard and returns the permanent administrator. Same call as configure_stalwart.py. */
export async function completeBootstrap(url: string, bootstrapPassword: string): Promise<Login> {
  const [result] = await jmap(url, { user: 'admin', secret: bootstrapPassword }, [
    ['x:Bootstrap/set', { update: { singleton: {} } }, '0'],
  ]);
  const singleton = result?.updated?.singleton;
  if (!singleton) {
    throw new Error('the bootstrap call returned no administrator');
  }
  return { user: String(singleton.username), secret: String(singleton.secret) };
}

/** The expression shapes the collector's submission policy uses (provision_collector_submission_credential.py). */
export const DEFAULT_IS_SENDER_ALLOWED =
  "!is_empty(authenticated_as) || !key_exists('spam-block', sender_domain)";

/** The collector's account may send only as one of `domains`: its envelope sender's domain must be one of them. */
export function collectorSenderExpression(address: string, domains: readonly string[]): Args {
  const then = domains.map((domain) => `sender_domain == '${domain}'`).join(' || ');
  return {
    match: {
      '0': { if: `authenticated_as == '${address}'`, then },
    },
    else: DEFAULT_IS_SENDER_ALLOWED,
  };
}

/**
 * One signing key for a domain set to manual DKIM management. The key is a
 * PKCS#8 PEM, given to Stalwart and never written anywhere else.
 */
export function dkimKeyCreate(domainId: string, selector: string, pkcs8Pem: string): Args {
  return {
    create: {
      key: {
        '@type': 'Dkim1RsaSha256',
        domainId,
        selector,
        privateKey: { '@type': 'Text', secret: pkcs8Pem },
      },
    },
  };
}

export function collectorMustMatchExpression(address: string): Args {
  return {
    match: { '0': { if: `authenticated_as == '${address}'`, then: 'false' } },
    else: 'true',
  };
}

/** A relay route to one stand-in, plain SMTP, self-signed certificates accepted. */
export function relayRoute(name: string, address: string, port: number): Args {
  return {
    '@type': 'Relay',
    name,
    address,
    port,
    protocol: 'smtp',
    implicitTls: false,
    allowInvalidCerts: true,
  };
}

/** Local domains are delivered locally; each stand-in domain goes to its own relay route; anything else to the plain one. */
export function outboundRouteExpression(
  perDomain: Array<[string, string]>,
  defaultRoute: string
): Args {
  const match: Record<string, Args> = {
    '0': { if: 'is_local_domain(rcpt_domain)', then: "'local'" },
  };
  perDomain.forEach(([domain, routeName], index) => {
    match[String(index + 1)] = { if: `rcpt_domain == '${domain}'`, then: `'${routeName}'` };
  });
  return { match, else: `'${defaultRoute}'` };
}

/** Stdout tracer, as configure_stalwart.py sets it, so the container log shows deliveries. */
export const STDOUT_TRACER: Args = {
  '@type': 'Stdout',
  ansi: false,
  multiline: false,
  enable: true,
  level: 'info',
  lossy: false,
  events: {},
  eventsPolicy: 'exclude',
};

/**
 * Offers DSN on the submission port to every client, logged in or not. Stalwart's
 * own default offers it only after login, and the collector's SMTP library reads
 * the offer from the greeting before it logs in, so under the default it leaves
 * the NOTIFY request out and no success report is ever written.
 */
export const DSN_ON_SUBMISSION: Args = {
  match: { '0': { if: 'local_port == 587', then: 'true' } },
  else: 'false',
};

/** The STARTTLS submission listener, as configure_stalwart.py creates it. */
export const SUBMISSION_LISTENER: Args = {
  name: 'submission',
  bind: { '[::]:587': true },
  protocol: 'smtp',
  useTls: true,
  tlsImplicit: false,
};
