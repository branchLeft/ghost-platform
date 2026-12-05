import { createServer, type IncomingMessage } from 'node:http';
import {
  ProspectDb,
  CURATED_FONTS,
  CURATED_OUTLET_TYPES,
  CURATED_THEMES,
} from 'ghost-platform-portal-data/prospect';
import { createPortalPool } from '../shell/pool.js';
import { createFrontDoor, type FrontDoorSession } from './app.js';
import { loadFrontDoorConfig } from './config.js';
import type { LogoVerdictSource } from './logoCheck.js';

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);
const config = loadFrontDoorConfig(process.env);
const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
const prospect = new ProspectDb(pool);

/**
 * No identity session is wired yet: `services/identity` has no prospect
 * application, and its verdict carries the subject and organisation but no
 * verified address. Until both exist every request is signed out, so nothing
 * is recorded.
 */
const signedOut = (_request: IncomingMessage): Promise<FrontDoorSession | undefined> =>
  Promise.resolve(undefined);

/**
 * No safety-service client is configured here, so every logo is answered
 * UNAVAILABLE and refused. Fail-closed: a logo is never accepted unchecked.
 */
const noVerdicts: LogoVerdictSource = { getVerdict: () => Promise.resolve(undefined) };

const frontDoor = createFrontDoor({
  publicOrigin: config.publicOrigin,
  session: signedOut,
  demo: prospect,
  choices: { themes: CURATED_THEMES, fonts: CURATED_FONTS, outletTypes: CURATED_OUTLET_TYPES },
  logo: { verdicts: noVerdicts },
  onError: writeLine,
});
createServer((request, response) => void frontDoor(request, response)).listen(config.port);
