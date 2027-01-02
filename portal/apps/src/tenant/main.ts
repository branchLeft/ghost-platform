import { createServer } from 'node:http';
import { TenantDb } from 'ghost-platform-portal-data/tenant';
import { readText } from '../shell/config.js';
import { ALPHA_OWNER_ADDRESS_VARIABLE, alphaOwnerAddressWarning } from '../shell/alphaOwner.js';
import { createPortalPool } from '../shell/pool.js';
import { loadTenantConfig } from './config.js';
import { createTenantPortal } from './app.js';
import { disabledLine, failureLine, loadSupportSettings } from './supportConfig.js';
import { withheldLine } from './thirdPartyOff.js';

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);
const config = loadTenantConfig(process.env);
const ownerWarning = alphaOwnerAddressWarning(process.env[ALPHA_OWNER_ADDRESS_VARIABLE]);
if (ownerWarning !== undefined) writeLine(ownerWarning);
const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
const { support, disabledBecause } = loadSupportSettings(process.env, readText, (code) =>
  process.stderr.write(`${failureLine(code)}\n`)
);
if (support === undefined) process.stderr.write(`${disabledLine(disabledBecause)}\n`);
const withheld = withheldLine();
if (withheld !== undefined && !config.allowPlaceholderCopy) process.stderr.write(`${withheld}\n`);
const portal = createTenantPortal({
  ...config,
  db: new TenantDb(pool),
  ...(support === undefined ? {} : { support }),
  onError: writeLine,
});
createServer((request, response) => void portal(request, response)).listen(config.port);
