import { createServer, type IncomingMessage } from 'node:http';
import { CALLBACK_PATH } from 'ghost-platform-identity/dist/index.js';
import {
  ProspectDb,
  CURATED_FONTS,
  CURATED_OUTLET_TYPES,
  CURATED_PLATFORMS,
  CURATED_THEMES,
} from 'ghost-platform-portal-data/prospect';
import { createPortalPool } from '../shell/pool.js';
import { createFrontDoor, type FrontDoorSession } from './app.js';
import { loadFrontDoorConfig } from './config.js';
import { createFrontDoorSignIn } from './signIn.js';
import { createRouter } from './router.js';
import { listedAdmission } from './audience.js';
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
 * No safety-service client is configured here, so the form asks for no logo, and
 * one would be answered UNAVAILABLE and refused: none is ever accepted unchecked.
 */
const noVerdicts: LogoVerdictSource = { getVerdict: () => Promise.resolve(undefined) };

const frontDoor = createFrontDoor({
  publicOrigin: config.publicOrigin,
  session,
  demo: prospect,
  acceptsAccount: config.acceptsAccount,
  choices: {
    themes: CURATED_THEMES,
    fonts: CURATED_FONTS,
    outletTypes: CURATED_OUTLET_TYPES,
    platforms: CURATED_PLATFORMS,
    logos: false,
  },
  logo: { verdicts: noVerdicts },
  onError: writeLine,
});

const route = createRouter({
  publicOrigin: config.publicOrigin,
  callbackPath: CALLBACK_PATH,
  signIn,
  frontDoor,
  onError: writeLine,
  admits:
    config.audience === 'listed'
      ? listedAdmission({ session, acceptsAccount: config.acceptsAccount, onError: writeLine })
      : undefined,
});

createServer((request, response) => void route(request, response)).listen(config.port);
