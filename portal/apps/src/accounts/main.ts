import { accountsClient } from 'ghost-platform-identity/dist/index.js';
import { FileMailSink } from 'ghost-platform-broker/mail-sink-files';
import { AccountMakerDb } from 'ghost-platform-portal-data/account-maker';
import { ConfigError, readText } from '../shell/config.js';
import { createPortalPool } from '../shell/pool.js';
import { loadAccountsConfig, type AccountsConfig } from './config.js';
import { runAccountPass } from './pass.js';

// One pass over the requests for an account, then exit: a timer runs it again. It has no
// address of its own; the front door only stores a request. Exit 0 when every step of the
// pass went through, 1 when one failed, 2 when the settings are unusable.

const CALL_TIMEOUT_MS = 10_000;

const writeLine = (line: string): void => void process.stderr.write(`${line}\n`);
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'non-error');

async function main(): Promise<number> {
  let config: AccountsConfig;
  try {
    config = loadAccountsConfig(process.env);
  } catch (error) {
    // Our own refusal names the setting; any other error could carry a path.
    const why = error instanceof ConfigError ? error.message : nameOf(error);
    writeLine(JSON.stringify({ event: 'accounts_settings_unusable', error: why }));
    return 2;
  }
  const pool = createPortalPool({ connectionString: config.databaseUrl, onError: writeLine });
  const testMail = new FileMailSink(config.testMailDir, Date.now);
  try {
    const { failed } = await runAccountPass({
      requests: new AccountMakerDb(pool),
      accounts: accountsClient({
        baseUrl: config.issuerUrl,
        token: () => readText(config.tokenFile).trim(),
        fetch: (url, init) => fetch(url, init),
        timeoutMs: CALL_TIMEOUT_MS,
        orgId: config.orgId,
        projectId: config.projectId,
      }),
      keepTestLink: async (address, link) => {
        const kept = await testMail.put(address, { subject: 'INVITATION', text: link });
        if (kept !== 'stored') throw new Error('the test mail sink did not keep the link');
      },
      nowMs: Date.now,
      log: writeLine,
    });
    return failed === 0 ? 0 : 1;
  } catch (error) {
    writeLine(JSON.stringify({ event: 'account_pass_failed', error: nameOf(error) }));
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// An explicit exit: a kept-alive connection to the log-in service must not hold the pass open.
process.exit(await main());
