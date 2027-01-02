import { createServer, type IncomingMessage } from 'node:http';
import { CALLBACK_PATH } from 'ghost-platform-identity/dist/index.js';
import {
  ProspectDb,
  CURATED_AUDIENCE_SIZES,
  CURATED_FONTS,
  CURATED_MOVE_WHEN,
  CURATED_OUTLET_TYPES,
  CURATED_PLATFORMS,
  CURATED_THEMES,
} from 'ghost-platform-portal-data/prospect';
import { ALPHA_OWNER_ADDRESS_VARIABLE, alphaOwnerAddressWarning } from '../shell/alphaOwner.js';
import { createPortalPool } from '../shell/pool.js';
import { createFrontDoor, type FrontDoorSession } from './app.js';
import { loadFrontDoorConfig } from './config.js';
import { createRequestLimits } from './requestLimit.js';
import { createFrontDoorSignIn } from './signIn.js';
import { createFrontDoorRoute } from './wiring.js';
import { UNCHECKED_LOGO_VERDICTS, type LogoVerdictSource } from './logoCheck.js';

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);
const config = loadFrontDoorConfig(process.env);
const ownerWarning = alphaOwnerAddressWarning(process.env[ALPHA_OWNER_ADDRESS_VARIABLE]);
if (ownerWarning !== undefined) writeLine(ownerWarning);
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
  demoZone: config.demoZone,
  session,
  demo: prospect,
  acceptsAccount: config.acceptsAccount,
  allowPlaceholderCopy: config.allowPlaceholderCopy,
  problemEmail: config.problemEmail,
  trialSignIn: config.trialSignIn,
  // Mounted only when the contact is configured: /extension answers 404 without it.
  ...(config.extensionContact === undefined
    ? {}
    : {
        extension: {
          ports: prospect,
          contact: config.extensionContact,
          choices: { audienceSizes: CURATED_AUDIENCE_SIZES, moveWhen: CURATED_MOVE_WHEN },
        },
      }),
  ...(config.alphaOwnerSubject === undefined
    ? {}
    : { alphaOwnerSubject: config.alphaOwnerSubject }),
  ...(config.alphaOwnerAddress === undefined
    ? {}
    : { alphaOwnerAddress: config.alphaOwnerAddress }),
  choices: {
    themes: CURATED_THEMES,
    fonts: CURATED_FONTS,
    outletTypes: CURATED_OUTLET_TYPES,
    platforms: CURATED_PLATFORMS,
    logos: false,
  },
  limits: createRequestLimits({ trustedProxies: config.trustedProxies }),
  // Off: logos are let through unchecked. On: they are checked, and with no safety client here they are refused.
  logo: { verdicts: config.pictureCheck ? noVerdicts : UNCHECKED_LOGO_VERDICTS },
  onError: writeLine,
});

const route = createFrontDoorRoute(config, {
  session,
  signIn,
  frontDoor,
  callbackPath: CALLBACK_PATH,
  onError: writeLine,
  staleSession: signIn.staleSession,
});

createServer((request, response) => void route(request, response)).listen(config.port);
