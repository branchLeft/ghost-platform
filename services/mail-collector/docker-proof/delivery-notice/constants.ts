/**
 * Names, addresses and pinned images shared by the host runner (run.ts) and
 * the in-network proof (proof.ts). Every name here is made up and under .test
 * or .example, so nothing in the proof can reach a real domain or host.
 */

export const NETWORK_NAME = 'dn-proof-net';
export const SUBNET = '172.30.250.0/24';
export const STALWART_NAME = 'dn-proof-stalwart';
export const RUNNER_NAME = 'dn-proof-runner';
/** The positive control: a container on Docker's default bridge, which must have a default route. */
export const CONTROL_NAME = 'dn-proof-control';

export const STALWART_IP = '172.30.250.10';
export const RUNNER_IP = '172.30.250.20';

/** The name Stalwart introduces itself as. The runner maps it to STALWART_IP. */
export const HOSTNAME = 'mx1.proof.test';

export const SENDER_DOMAIN = 'send.proof.test';
/** The envelope sender of every submission, and the mailbox the notices land in. */
export const RETURN_ADDRESS = `outcomes@${SENDER_DOMAIN}`;
export const COLLECTOR_ADDRESS = `collector@${SENDER_DOMAIN}`;

/** A sites domain, the shared one a paying site's mail is sent from. Its own envelope sender and key. */
export const SITES_DOMAIN = 'sites.proof.test';
/** The envelope sender of a site's submissions, and the mailbox its notices land in. */
export const SITES_RETURN_ADDRESS = `outcomes@${SITES_DOMAIN}`;
/** A site's own host, below the sites domain. It is never created as a domain: only its parent is. */
export const SITE_CHECKED_DOMAIN = `herald.${SITES_DOMAIN}`;
/** The From address of a site's message. */
export const SITE_ADDRESS = `noreply@${SITE_CHECKED_DOMAIN}`;
/** The DKIM selector of the sites domain's one key. */
export const DKIM_SELECTOR = 'proof';

/** One stand-in receiver per behaviour, each on its own recipient domain and port. */
export const RECEIVERS = {
  plain: 'plain.receiver.test',
  dsn: 'dsn.receiver.test',
  refuse: 'refuse.receiver.test',
} as const;

export const STANDIN_PORTS = {
  plain: 2525,
  dsn: 2526,
  refuse: 2527,
} as const;

/** How long each case waits for notices, and how often it looks. */
export const WINDOW_MS = 60_000;
export const POLL_MS = 2_000;

/** Pinned by digest. The Stalwart pin is the one production runs; the Node pin is the one the drain proof uses. */
export const STALWART_IMAGE =
  'stalwartlabs/stalwart:v0.16.17@sha256:a8108e19bd927e172d4d8c128907b8dfc93fd180ae8ee07dccdd42cb97eb9dfa';
export const NODE_IMAGE =
  'node:26.5.0-bookworm-slim@sha256:2d49d876e96237d76de412761cf05dbfe5aee325cc4406a4d41d5824c5bb8beb';

/** The compiled proof, relative to the service directory the runner mounts at /work. */
export const PROOF_JS = 'dist/delivery-notice/docker-proof/delivery-notice/proof.js';
/** The compiled positive control for the isolation check, same directory layout. */
export const DEFAULT_ROUTE_JS =
  'dist/delivery-notice/docker-proof/delivery-notice/default-route.js';
