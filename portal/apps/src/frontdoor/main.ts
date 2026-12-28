import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { CALLBACK_PATH } from 'ghost-platform-identity/dist/index.js';
import {
  ProspectDb,
  CURATED_FONTS,
  CURATED_OUTLET_TYPES,
  CURATED_THEMES,
} from 'ghost-platform-portal-data/prospect';
import { createPortalPool } from '../shell/pool.js';
import { createFrontDoor, type FrontDoorSession } from './app.js';
import { loadFrontDoorConfig } from './config.js';
import { createRequestLimits } from './requestLimit.js';
import { createFrontDoorSignIn } from './signIn.js';
import type { LogoVerdictSource } from './logoCheck.js';

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);
const config = loadFrontDoorConfig(process.env);
const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
const prospect = new ProspectDb(pool);
const signIn = createFrontDoorSignIn(config, { onError: writeLine });

/**
 * The signed-in prospect, read from the shell's session the way the console
 * reads its own. Only a session whose address the identity service verified
 * reaches the routes; any other request is signed out, so nothing is recorded.
 */
const session = (request: IncomingMessage): Promise<FrontDoorSession | undefined> => {
  const signed = signIn.signedIn(request);
  if (signed?.address === undefined) return Promise.resolve(undefined);
  return Promise.resolve({ subject: signed.subject, address: signed.address });
};

/**
 * No safety-service client is configured here, so every logo is answered
 * UNAVAILABLE and refused. Fail-closed: a logo is never accepted unchecked.
 */
const noVerdicts: LogoVerdictSource = { getVerdict: () => Promise.resolve(undefined) };

const frontDoor = createFrontDoor({
  publicOrigin: config.publicOrigin,
  session,
  demo: prospect,
  acceptsAccount: config.acceptsAccount,
  limits: createRequestLimits({ trustedProxies: config.trustedProxies }),
  choices: { themes: CURATED_THEMES, fonts: CURATED_FONTS, outletTypes: CURATED_OUTLET_TYPES },
  logo: { verdicts: noVerdicts },
  onError: writeLine,
});

/** Sign-in and sign-out belong to the shell; every other path is the front door's. */
const route = (request: IncomingMessage, response: ServerResponse): Promise<void> => {
  const path = new URL(request.url ?? '/', config.publicOrigin).pathname;
  return path === '/login' || path === '/logout' || path === CALLBACK_PATH
    ? signIn(request, response)
    : frontDoor(request, response);
};

createServer((request, response) => void route(request, response)).listen(config.port);
